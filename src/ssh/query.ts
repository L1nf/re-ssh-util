import { SshError } from '../util/errors.js';
import { clampInt } from '../util/numeric.js';
import { globToRegExp, type RemotePath } from '../util/paths.js';
import { buildPosixStatManyScript, shQuote } from '../util/shell.js';
import type { SshSession } from './session.js';
import type {
  FileType,
  FindOptions,
  FindResult,
  GrepOptions,
  GrepResult,
  ListEntry,
  ListOptions,
  ListResult,
  StatResult,
} from './types.js';
import {
  buildFindScript,
  buildGrepScript,
  buildListScript,
  buildStatManyScript,
  psCommand,
} from './windows.js';

function normalizeType(raw: string): Exclude<FileType, null> {
  const t = raw.toLowerCase();
  if (t.includes('directory')) return 'directory';
  if (t.includes('link')) return 'symlink';
  if (t.includes('file')) return 'file';
  return 'other';
}

function toNumberOrNull(raw: string | undefined): number | null {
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

/** Trailing "/" makes find dereference a symlinked search root (merged-usr /bin -> usr/bin). */
function searchRoot(rp: RemotePath): string {
  return rp.shell.endsWith('/') ? rp.shell : `${rp.shell}/`;
}

function notADir(host: string, display: string): SshError {
  return new SshError('REMOTE_NOT_FOUND', `Remote path is not an existing directory: ${display}`, { host });
}

/** One `test -d` round-trip; REMOTE_NOT_FOUND unless the search root is a directory. */
async function assertPosixDir(
  session: SshSession,
  host: string,
  rp: RemotePath,
  timeoutMs: number,
  context: string,
): Promise<void> {
  const check = await session.ssh(host, `test -d ${shQuote(rp.shell)}`, Math.min(session.cmdTimeoutMs(), timeoutMs));
  if (check.code === 255) throw session.sshFailure(host, check, `${context} precheck`);
  if (check.code !== 0) throw notADir(host, rp.display);
}

/** Single-path stat over the same batched script and parser as statMany. */
export async function stat(session: SshSession, host: string, remotePath: string): Promise<StatResult> {
  const [result] = await statMany(session, host, [remotePath]);
  if (!result) throw new SshError('REMOTE_ERROR', `Unparseable stat output for ${remotePath}`, { host });
  return result;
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
  session.checkHost(host);
  if (remotePaths.length === 0) return [];
  const resolved = await Promise.all(remotePaths.map((p) => session.remotePath(host, p)));
  const results = new Array<StatResult | null>(remotePaths.length).fill(null);
  const chunks = await runKindChunks(
    session,
    host,
    resolved,
    session.cmdTimeoutMs(),
    'stat',
    (shellPaths, isWindows) =>
      isWindows ? buildStatManyScript(shellPaths) : buildPosixStatManyScript(shellPaths),
  );
  for (const { indexes, isWindows, out } of chunks) {
    if (isWindows) parseWindowsStatMany(out, indexes, resolved, host, results);
    else parsePosixStatMany(out, indexes, resolved, host, results);
  }
  return results;
}

const CHUNK_SIZE = 100;

interface KindChunk {
  /** Indexes into the resolved input list, in input order. */
  indexes: number[];
  isWindows: boolean;
  out: string;
}

/**
 * Partition resolved paths by OS kind and run one script per 100-path chunk,
 * so a single call may mix POSIX and Windows paths. `build` receives the
 * shell-form paths of one chunk; Windows scripts are wrapped as PowerShell.
 */
export async function runKindChunks(
  session: SshSession,
  host: string,
  resolved: readonly RemotePath[],
  timeoutMs: number,
  context: string,
  build: (shellPaths: string[], isWindows: boolean) => string,
): Promise<KindChunk[]> {
  const posix: number[] = [];
  const windows: number[] = [];
  resolved.forEach((rp, i) => (rp.kind === 'windows' ? windows : posix).push(i));
  const chunks: KindChunk[] = [];
  for (const indexes of [posix, windows]) {
    for (let start = 0; start < indexes.length; start += CHUNK_SIZE) {
      const chunk = indexes.slice(start, start + CHUNK_SIZE);
      const isWindows = resolved[chunk[0]].kind === 'windows';
      const script = build(
        chunk.map((i) => resolved[i].shell),
        isWindows,
      );
      const res = await session.ssh(host, isWindows ? psCommand(script) : script, timeoutMs);
      if (res.code !== 0) throw session.sshFailure(host, res, `${context} ${chunk.length} paths`);
      chunks.push({ indexes: chunk, isWindows, out: res.stdout });
    }
  }
  return chunks;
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

/**
 * Page a full listing locally: the glob filters entry names and offset/limit
 * select one page. `total` counts entries after the filter; `next_offset`
 * is set when more pages follow.
 */
function paginate(host: string, rp: RemotePath, entries: ListEntry[], opts: ListOptions): ListResult {
  const matcher = opts.glob ? globToRegExp(opts.glob, rp.kind === 'windows' ? 'i' : '') : null;
  const filtered = matcher ? entries.filter((e) => matcher.test(e.name)) : entries;
  const total = filtered.length;
  const offset = clampInt(opts.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = clampInt(opts.limit, 200, 1, 2000);
  const page = filtered.slice(offset, offset + limit);
  const truncated = offset + page.length < total;
  return {
    host,
    path: rp.display,
    total,
    offset,
    entries: page,
    truncated,
    ...(truncated ? { next_offset: offset + page.length } : {}),
  };
}

export async function list(
  session: SshSession,
  host: string,
  remotePath: string,
  opts: ListOptions = {},
): Promise<ListResult> {
  session.checkHost(host);
  const rp = await session.remotePath(host, remotePath);
  if (rp.kind === 'windows') {
    const res = await session.ssh(host, psCommand(buildListScript(rp.shell)), session.cmdTimeoutMs());
    if (res.code !== 0) throw session.sshFailure(host, res, `ls ${remotePath}`);
    const out = res.stdout.trim();
    if (out === 'ARRE_NOTFOUND') {
      throw notADir(host, rp.display);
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
    return paginate(host, rp, entries, opts);
  }
  const q = shQuote(rp.shell);
  let withMtime = true;
  let res = await session.ssh(host, `LC_ALL=C ls -la --time-style=+%s -- ${q}`, session.cmdTimeoutMs());
  if (res.code !== 0 && /illegal option|invalid option|unrecognized option/i.test(res.stderr)) {
    withMtime = false;
    res = await session.ssh(host, `LC_ALL=C ls -la -- ${q}`, session.cmdTimeoutMs());
  }
  if (res.code !== 0) {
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
  return paginate(host, rp, entries, opts);
}

export async function find(
  session: SshSession,
  host: string,
  remotePath: string,
  opts: FindOptions = {},
): Promise<FindResult> {
  session.checkHost(host);
  const rp = await session.remotePath(host, remotePath);
  const maxDepth = clampInt(opts.maxDepth, 3, 1, 10);
  const maxResults = clampInt(opts.maxResults, 50, 1, 1000);
  const timeoutS = clampInt(opts.timeoutS, 30, 1, 300);

  let out: string;
  if (rp.kind === 'windows') {
    const res = await session.ssh(
      host,
      psCommand(buildFindScript(rp.shell, maxDepth, maxResults + 1, opts.pattern)),
      timeoutS * 1000,
    );
    if (res.code !== 0) throw session.sshFailure(host, res, `find ${remotePath}`);
    if (res.stdout.trim() === 'ARRE_NOTFOUND') throw notADir(host, rp.display);
    out = res.stdout;
  } else {
    // The find timeout bounds the whole operation, including the precheck.
    await assertPosixDir(session, host, rp, timeoutS * 1000, 'find');

    const namePart = opts.pattern ? ` -name ${shQuote(opts.pattern)}` : '';
    const cmd =
      `LC_ALL=C find ${shQuote(searchRoot(rp))} -maxdepth ${maxDepth} -type f${namePart} -print 2>/dev/null | ` +
      `head -n ${maxResults + 1}`;
    const res = await session.ssh(host, cmd, timeoutS * 1000);
    if (res.code !== 0 && res.code !== 141) throw session.sshFailure(host, res, `find ${remotePath}`);
    out = res.stdout;
  }
  const { matches, truncated } = capLines(out, maxResults);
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
  session.checkHost(host);
  if (typeof pattern !== 'string' || pattern.length === 0 || /[\0\n\r]/.test(pattern)) {
    throw new SshError('INVALID_INPUT', 'Pattern must be non-empty and free of control characters');
  }
  const rp = await session.remotePath(host, remotePath);
  const maxDepth = clampInt(opts.maxDepth, 3, 1, 10);
  const maxResults = clampInt(opts.maxResults, 50, 1, 200);
  const timeoutS = clampInt(opts.timeoutS, 30, 1, 300);
  const mode: 'literal' | 'regex' = opts.regex ? 'regex' : 'literal';

  let out: string;
  if (rp.kind === 'windows') {
    const res = await session.ssh(
      host,
      psCommand(buildGrepScript(rp.shell, pattern, maxDepth, maxResults + 1, mode === 'literal')),
      timeoutS * 1000,
    );
    if (res.code !== 0) throw session.sshFailure(host, res, `grep ${remotePath}`);
    if (res.stdout.trim() === 'ARRE_NOTFOUND') throw notADir(host, rp.display);
    out = res.stdout;
  } else {
    await assertPosixDir(session, host, rp, timeoutS * 1000, 'grep');

    const fixed = mode === 'literal' ? '-F' : '-E';
    const cmd =
      `LC_ALL=C find ${shQuote(searchRoot(rp))} -maxdepth ${maxDepth} -type f -print0 2>/dev/null | ` +
      `xargs -0 -r grep -l -a ${fixed} -- ${shQuote(pattern)} 2>/dev/null | head -n ${maxResults + 1}`;
    const res = await session.ssh(host, cmd, timeoutS * 1000);
    if (res.code !== 0 && res.code !== 123) throw session.sshFailure(host, res, `grep ${remotePath}`);
    out = res.stdout;
  }
  const { matches, truncated } = capLines(out, maxResults);
  return { host, path: rp.display, pattern, mode, matches, count: matches.length, truncated };
}
