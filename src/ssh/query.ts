import { SshError, assertHost, excerpt } from '../util/errors.js';
import type { RemotePath } from '../util/paths.js';
import { buildPosixStatManyScript, shQuote } from '../util/shell.js';
import type { SshSession } from './session.js';
import type {
  FileType,
  FindOptions,
  FindResult,
  GrepOptions,
  GrepResult,
  ListEntry,
  ListResult,
  StatResult,
} from './types.js';
import {
  buildFindScript,
  buildGrepScript,
  buildListScript,
  buildStatManyScript,
  buildStatScript,
  psCommand,
} from './windows.js';

export function normalizeType(raw: string): Exclude<FileType, null> {
  const t = raw.toLowerCase();
  if (t.includes('directory')) return 'directory';
  if (t.includes('link')) return 'symlink';
  if (t.includes('file')) return 'file';
  return 'other';
}

export function toNumberOrNull(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Split remote output lines and cap them, reporting whether more existed. */
function capLines(raw: string, maxResults: number): { matches: string[]; truncated: boolean } {
  let matches = raw.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const truncated = matches.length > maxResults;
  if (truncated) matches = matches.slice(0, maxResults);
  return { matches, truncated };
}

export async function stat(session: SshSession, host: string, remotePath: string): Promise<StatResult> {
  assertHost(host);
  session.checkHost(host);
  const rp = await session.remotePath(host, remotePath);
  if (rp.kind === 'windows') {
    const res = await session.ssh(host, psCommand(buildStatScript(rp.shell)), session.cmdTimeoutMs());
    if (res.code !== 0) throw session.sshFailure(host, res, `stat ${remotePath}`);
    const line = res.stdout.trim().split('\n')[0];
    if (line === 'ARRE_NOTFOUND') {
      return { host, path: rp.display, exists: false, type: null, size: null, mtime: null, readable: null };
    }
    const [marker, type, size, mtime, ro, target] = line.split('|');
    if (marker !== 'ARRE_STAT') throw new SshError('REMOTE_ERROR', `Unparseable Windows stat output: ${excerpt(line)}`);
    return {
      host,
      path: rp.display,
      exists: true,
      type: type as FileType,
      size: toNumberOrNull(size),
      mtime: toNumberOrNull(mtime),
      readable: ro === '1',
      ...(target ? { target } : {}),
    };
  }
  const q = shQuote(rp.shell);
  const cmd =
    `if [ ! -e ${q} ] && [ ! -L ${q} ]; then echo __NOT_FOUND__; exit 0; fi; ` +
    `[ -r ${q} ] && echo __READABLE__=1 || echo __READABLE__=0; ` +
    `if [ -L ${q} ]; then printf '__LINK__%s\\n' "$(readlink ${q})"; fi; ` +
    `stat -L -c '%F|%s|%Y' -- ${q} 2>/dev/null || stat -L -f '%HT|%z|%m' -- ${q}`;
  const res = await session.ssh(host, cmd, session.cmdTimeoutMs());
  if (res.code !== 0) throw session.sshFailure(host, res, `stat ${remotePath}`);
  const lines = res.stdout.trim().split('\n');
  if (lines[0] === '__NOT_FOUND__') {
    return { host, path: rp.display, exists: false, type: null, size: null, mtime: null, readable: null };
  }
  const linkLine = lines.find((l) => l.startsWith('__LINK__'));
  const statLine = lines[lines.length - 1];
  const [typeRaw, sizeRaw, mtimeRaw] = statLine.split('|');
  return {
    host,
    path: rp.display,
    exists: true,
    type: normalizeType(typeRaw ?? ''),
    size: toNumberOrNull(sizeRaw),
    mtime: toNumberOrNull(mtimeRaw),
    readable: lines.some((l) => l === '__READABLE__=1'),
    ...(linkLine !== undefined ? { target: linkLine.slice('__LINK__'.length) } : {}),
  };
}

/**
 * Stat many paths with one round-trip per 100-path chunk, POSIX and Windows
 * paths partitioned so a single call may mix both. Returns one entry per
 * input, in input order; missing paths report `exists: false` and an
 * unparseable marker yields null (callers treat it as a skipped stat).
 */
export async function statMany(
  session: SshSession,
  host: string,
  remotePaths: string[],
): Promise<Array<StatResult | null>> {
  assertHost(host);
  session.checkHost(host);
  if (remotePaths.length === 0) return [];
  const results = new Array<StatResult | null>(remotePaths.length).fill(null);
  const resolved = await Promise.all(remotePaths.map((p) => session.remotePath(host, p)));
  const posix: number[] = [];
  const windows: number[] = [];
  resolved.forEach((rp, i) => (rp.kind === 'windows' ? windows : posix).push(i));

  const chunkSize = 100;
  for (const indexes of [posix, windows]) {
    for (let start = 0; start < indexes.length; start += chunkSize) {
      const chunk = indexes.slice(start, start + chunkSize);
      const isWindows = resolved[chunk[0]].kind === 'windows';
      const cmd = isWindows
        ? psCommand(buildStatManyScript(chunk.map((i) => resolved[i].shell)))
        : buildPosixStatManyScript(chunk.map((i) => resolved[i].shell));
      const res = await session.ssh(host, cmd, session.cmdTimeoutMs());
      if (res.code !== 0) throw session.sshFailure(host, res, `stat ${chunk.length} paths`);
      if (isWindows) parseWindowsStatMany(res.stdout, chunk, resolved, host, results);
      else parsePosixStatMany(res.stdout, chunk, resolved, host, results);
    }
  }
  return results;
}

function parseWindowsStatMany(
  out: string,
  indexes: number[],
  resolved: RemotePath[],
  host: string,
  results: Array<StatResult | null>,
): void {
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [marker, nRaw, ...rest] = line.split('|');
    const n = Number(nRaw);
    if (!Number.isInteger(n) || n < 0 || n >= indexes.length) continue;
    const at = indexes[n];
    const rp = resolved[at];
    if (marker === 'ARRE_NOTFOUND') {
      results[at] = {
        host,
        path: rp.display,
        exists: false,
        type: null,
        size: null,
        mtime: null,
        readable: null,
      };
      continue;
    }
    if (marker !== 'ARRE_STAT') continue;
    const [type, size, mtime, ro, ...tgt] = rest;
    const target = tgt.join('|');
    results[at] = {
      host,
      path: rp.display,
      exists: true,
      type: type as FileType,
      size: toNumberOrNull(size),
      mtime: toNumberOrNull(mtime),
      readable: ro === '1',
      ...(target ? { target } : {}),
    };
  }
}

function parsePosixStatMany(
  out: string,
  indexes: number[],
  resolved: RemotePath[],
  host: string,
  results: Array<StatResult | null>,
): void {
  const links = new Map<number, string>();
  for (const line of out.split('\n')) {
    if (!line.startsWith('__ARRE_LINK__')) continue;
    const rest = line.slice('__ARRE_LINK__'.length);
    const sep = rest.indexOf('|');
    const n = Number(rest.slice(0, sep));
    if (sep > 0 && Number.isInteger(n)) links.set(n, rest.slice(sep + 1));
  }
  for (const line of out.split('\n')) {
    if (!line.startsWith('__ARRE_STAT__')) continue;
    const [nRaw, readable, typeRaw, sizeRaw, mtimeRaw] = line
      .slice('__ARRE_STAT__'.length)
      .split('|');
    const n = Number(nRaw);
    if (!Number.isInteger(n) || n < 0 || n >= indexes.length) continue;
    const at = indexes[n];
    const rp = resolved[at];
    if (readable === 'NOT_FOUND') {
      results[at] = {
        host,
        path: rp.display,
        exists: false,
        type: null,
        size: null,
        mtime: null,
        readable: null,
      };
      continue;
    }
    const target = links.get(n);
    results[at] = {
      host,
      path: rp.display,
      exists: true,
      type: normalizeType(typeRaw ?? ''),
      size: toNumberOrNull(sizeRaw),
      mtime: toNumberOrNull(mtimeRaw),
      readable: readable === '1',
      ...(target !== undefined ? { target } : {}),
    };
  }
}

export async function list(session: SshSession, host: string, remotePath: string): Promise<ListResult> {
  assertHost(host);
  session.checkHost(host);
  const rp = await session.remotePath(host, remotePath);
  if (rp.kind === 'windows') {
    const res = await session.ssh(host, psCommand(buildListScript(rp.shell)), session.cmdTimeoutMs());
    if (res.code !== 0) throw session.sshFailure(host, res, `ls ${remotePath}`);
    const out = res.stdout.trim();
    if (out === 'ARRE_NOTFOUND') {
      throw new SshError('REMOTE_NOT_FOUND', `Remote path not found: ${rp.display}`, { host });
    }
    const entries: ListEntry[] = [];
    for (const line of out.split('\n')) {
      const [marker, type, size, mtime, , , name] = line.split('|');
      if (marker !== 'ARRE_ENTRY' || !name) continue;
      entries.push({
        name,
        type: type as ListEntry['type'],
        size: toNumberOrNull(size),
        mtime: toNumberOrNull(mtime),
      });
    }
    return { host, path: rp.display, entries };
  }
  const q = shQuote(rp.shell);
  let withMtime = true;
  let res = await session.ssh(host, `LC_ALL=C ls -la --time-style=+%s -- ${q}`, session.cmdTimeoutMs());
  if (res.code !== 0 && /illegal option|invalid option|unrecognized option/i.test(res.stderr)) {
    withMtime = false;
    res = await session.ssh(host, `LC_ALL=C ls -la -- ${q}`, session.cmdTimeoutMs());
  }
  if (res.code !== 0) {
    if (/no such file or directory/i.test(res.stderr)) {
      throw new SshError('REMOTE_NOT_FOUND', `Remote path not found: ${remotePath}`, { host });
    }
    if (/permission denied/i.test(res.stderr)) {
      throw new SshError('PERMISSION_DENIED', `Permission denied listing ${remotePath}`, {
        host,
        stderr: excerpt(res.stderr),
      });
    }
    throw session.sshFailure(host, res, `ls ${remotePath}`);
  }
  const entries: ListEntry[] = [];
  for (const line of res.stdout.split('\n')) {
    if (!line.trim() || /^total\s+\d+/i.test(line.trim())) continue;
    const parts = line.trim().split(/\s+/);
    // GNU with --time-style=+%s: perms nlink owner group size mtime name(6+)
    // BSD ls -la:                  perms nlink owner group size "Mon DD HH:MM" name(8+)
    const nameIdx = withMtime ? 6 : 8;
    if (parts.length < nameIdx + 1) continue;
    const perms = parts[0];
    if (!/^[\-bcdlps]/.test(perms)) continue;
    let name = parts.slice(nameIdx).join(' ');
    if (name === '.' || name === '..') continue;
    const linkSplit = name.split(' -> ');
    if (linkSplit.length > 1) name = linkSplit[0];
    const typeChar = perms[0];
    const type: ListEntry['type'] =
      typeChar === 'd' ? 'directory' : typeChar === 'l' ? 'symlink' : typeChar === '-' ? 'file' : 'other';
    const size = Number(parts[4]);
    const mtime = withMtime && Number.isFinite(Number(parts[5])) ? Number(parts[5]) : null;
    entries.push({ name, type, size: Number.isFinite(size) ? size : null, mtime });
  }
  return { host, path: rp.display, entries };
}

export async function find(
  session: SshSession,
  host: string,
  remotePath: string,
  opts: FindOptions = {},
): Promise<FindResult> {
  assertHost(host);
  session.checkHost(host);
  const rp = await session.remotePath(host, remotePath);
  const maxDepth = Math.min(10, Math.max(1, opts.maxDepth ?? 3));
  const maxResults = Math.min(1000, Math.max(1, opts.maxResults ?? 50));
  const timeoutS = Math.min(300, Math.max(1, opts.timeoutS ?? 30));

  if (rp.kind === 'windows') {
    const res = await session.ssh(host, psCommand(buildFindScript(rp.shell, maxDepth, opts.pattern)), timeoutS * 1000);
    if (res.code !== 0) throw session.sshFailure(host, res, `find ${remotePath}`);
    if (res.stdout.trim() === 'ARRE_NOTFOUND') {
      throw new SshError('REMOTE_NOT_FOUND', `Search root is not an existing directory: ${rp.display}`, { host });
    }
    const { matches, truncated } = capLines(res.stdout, maxResults);
    return {
      host,
      path: rp.display,
      ...(opts.pattern ? { pattern: opts.pattern } : {}),
      matches,
      count: matches.length,
      truncated,
    };
  }

  // The find timeout bounds the whole operation, including the precheck.
  const q = shQuote(rp.shell);
  const precheckMs = Math.min(session.cmdTimeoutMs(), timeoutS * 1000);
  const check = await session.ssh(host, `test -d ${q}`, precheckMs);
  if (check.code === 255) throw session.sshFailure(host, check, 'find precheck');
  if (check.code !== 0) {
    throw new SshError('REMOTE_NOT_FOUND', `Search root is not an existing directory: ${rp.display}`, {
      host,
    });
  }

  const namePart = opts.pattern ? ` -name ${shQuote(opts.pattern)}` : '';
  // Trailing slash makes find dereference a symlinked search root
  // (e.g. merged-usr /bin -> usr/bin); plain roots are unaffected.
  const root = rp.shell.endsWith('/') ? rp.shell : `${rp.shell}/`;
  const cmd =
    `LC_ALL=C find ${shQuote(root)} -maxdepth ${maxDepth} -type f${namePart} -print 2>/dev/null | head -n ${maxResults + 1}`;
  const res = await session.ssh(host, cmd, timeoutS * 1000);
  if (res.code !== 0 && res.code !== 141) throw session.sshFailure(host, res, `find ${remotePath}`);

  const { matches, truncated } = capLines(res.stdout, maxResults);
  return {
    host,
    path: rp.display,
    ...(opts.pattern ? { pattern: opts.pattern } : {}),
    matches,
    count: matches.length,
    truncated,
  };
}

/**
 * Bounded remote content search: list files under a directory whose content
 * matches a pattern (binary files searched as text via grep -a, which is the
 * reverse-engineering use case). Bound by depth, result count and timeout.
 */
export async function grep(
  session: SshSession,
  host: string,
  remotePath: string,
  pattern: string,
  opts: GrepOptions = {},
): Promise<GrepResult> {
  assertHost(host);
  session.checkHost(host);
  if (typeof pattern !== 'string' || pattern.length === 0 || /[\0\n\r]/.test(pattern)) {
    throw new SshError('INVALID_INPUT', 'Pattern must be non-empty and free of control characters');
  }
  const rp = await session.remotePath(host, remotePath);
  const maxDepth = Math.min(10, Math.max(1, opts.maxDepth ?? 3));
  const maxResults = Math.min(200, Math.max(1, opts.maxResults ?? 50));
  const timeoutS = Math.min(300, Math.max(1, opts.timeoutS ?? 30));
  const mode: 'literal' | 'regex' = opts.regex ? 'regex' : 'literal';

  if (rp.kind === 'windows') {
    const res = await session.ssh(
      host,
      psCommand(buildGrepScript(rp.shell, pattern, maxDepth, mode === 'literal')),
      timeoutS * 1000,
    );
    if (res.code !== 0) throw session.sshFailure(host, res, `grep ${remotePath}`);
    if (res.stdout.trim() === 'ARRE_NOTFOUND') {
      throw new SshError('REMOTE_NOT_FOUND', `Search root is not an existing directory: ${rp.display}`, { host });
    }
    const { matches, truncated } = capLines(res.stdout, maxResults);
    return { host, path: rp.display, pattern, mode, matches, count: matches.length, truncated };
  }

  const q = shQuote(rp.shell);
  const precheckMs = Math.min(session.cmdTimeoutMs(), timeoutS * 1000);
  const check = await session.ssh(host, `test -d ${q}`, precheckMs);
  if (check.code === 255) throw session.sshFailure(host, check, 'grep precheck');
  if (check.code !== 0) {
    throw new SshError('REMOTE_NOT_FOUND', `Search root is not an existing directory: ${rp.display}`, {
      host,
    });
  }

  const fixed = mode === 'literal' ? '-F' : '-E';
  // Trailing slash makes find dereference a symlinked search root
  // (e.g. merged-usr /bin -> usr/bin); plain roots are unaffected.
  const root = rp.shell.endsWith('/') ? rp.shell : `${rp.shell}/`;
  const cmd =
    `LC_ALL=C find ${shQuote(root)} -maxdepth ${maxDepth} -type f -print0 2>/dev/null | ` +
    `xargs -0 -r grep -l -a ${fixed} -- ${shQuote(pattern)} 2>/dev/null | head -n ${maxResults + 1}`;
  const res = await session.ssh(host, cmd, timeoutS * 1000);
  if (res.code !== 0 && res.code !== 123) throw session.sshFailure(host, res, `grep ${remotePath}`);

  const { matches, truncated } = capLines(res.stdout, maxResults);
  return { host, path: rp.display, pattern, mode, matches, count: matches.length, truncated };
}
