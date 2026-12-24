import path from 'node:path';
import { mapLimit } from '../util/async.js';
import { parseBinaryDynamic, parseBinarySymbols, type BinaryDynamicInfo } from '../binary/binary.js';
import { SshError, assertHost, assertRemotePath } from '../util/errors.js';
import { countByStatus, depCandidates, depSearchDirs } from './deps.js';
import { fetchFile } from './fetch.js';
import { find, statMany } from './query.js';
import type { SshSession } from './session.js';
import type {
  DepFetchEntry,
  DepsResult,
  DirFetchEntry,
  DirFetchOptions,
  DirFetchResult,
  ResolveResult,
  StatResult,
  SymbolResolution,
} from './types.js';

/** Shared dependency context: format-aware dynamic info plus ordered remote search dirs. */
async function depContext(session: SshSession, localPath: string, extraDirs?: string[]) {
  const info = await parseBinaryDynamic(localPath);
  const meta = await session.store.metadataFor(localPath);
  const originDir = meta?.remote_path ? path.posix.dirname(meta.remote_path) : null;
  return {
    info,
    originDir,
    dirs: depSearchDirs(info, originDir, extraDirs),
  };
}

/** Probe and fetch one dependency from its ordered candidate paths. */
async function fetchNeeded(
  session: SshSession,
  host: string,
  name: string,
  candidates: string[],
  maxBytes?: number,
): Promise<DepFetchEntry> {
  try {
    const r = await fetchFile(session, host, candidates, maxBytes);
    return {
      name,
      status: r.cache_hit ? 'cache_hit' : 'fetched',
      remote_path: r.remote_path,
      local_path: r.local_path,
      sha256: r.sha256,
      cache_hit: r.cache_hit,
    };
  } catch (err) {
    if (err instanceof SshError && err.code === 'REMOTE_NOT_FOUND') {
      return { name, status: 'not_found', tried: candidates };
    }
    return {
      name,
      status: 'error',
      tried: candidates,
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof SshError ? { error_code: err.code } : {}),
    };
  }
}

/** BFS dependency closure shared by fetchDeps and resolveSymbol. */
async function collectDependencies(
  session: SshSession,
  host: string,
  localPath: string,
  opts: { extraDirs?: string[]; skip?: string[]; maxBytes?: number; maxDepth?: number },
): Promise<{
  root: { info: BinaryDynamicInfo; originDir: string | null; dirs: string[] };
  needed: DepFetchEntry[];
  truncated: boolean;
  maxDepth: number;
}> {
  const maxDepth = Math.min(3, Math.max(1, opts.maxDepth ?? 1));
  const maxLibs = 64;
  const skip = new Set(opts.skip ?? []);
  const root = await depContext(session, localPath, opts.extraDirs);

  type Pending = {
    name: string;
    depth: number;
    info: BinaryDynamicInfo;
    dirs: string[];
    originDir: string | null;
  };
  let level: Pending[] = root.info.needed.map((name) => ({
    name,
    depth: 1,
    info: root.info,
    dirs: root.dirs,
    originDir: root.originDir,
  }));
  const needed: DepFetchEntry[] = [];
  const visited = new Set<string>();
  let truncated = false;

  while (level.length > 0 && needed.length < maxLibs) {
    const batch = level.filter((item) => {
      if (visited.has(item.name)) return false;
      visited.add(item.name);
      return true;
    });
    level = [];
    const admitted = batch.slice(0, maxLibs - needed.length);
    if (admitted.length < batch.length) truncated = true;
    if (admitted.length === 0) break;

    const entries = await mapLimit(admitted, 3, async (item): Promise<DepFetchEntry> => {
      if (skip.has(item.name)) return { name: item.name, status: 'skipped', depth: item.depth };
      const entry = await fetchNeeded(
        session,
        host,
        item.name,
        depCandidates(item.name, item.info, item.dirs, item.originDir),
        opts.maxBytes,
      );
      return { ...entry, depth: item.depth };
    });

    for (const entry of entries) needed.push(entry);

    // Expand one BFS level at a time; parse the fetched children in parallel
    // (local ELF/PE/Mach-O reads, no remote traffic).
    const expandable = entries.filter((entry) => (entry.depth ?? 1) < maxDepth && entry.local_path);
    const children = await mapLimit(expandable, 4, async (entry) => ({
      depth: entry.depth ?? 1,
      child: await depContext(session, entry.local_path!, opts.extraDirs).catch(() => null),
    }));
    for (const { depth, child } of children) {
      if (!child) continue;
      for (const name of child.info.needed) {
        level.push({
          name,
          depth: depth + 1,
          info: child.info,
          dirs: child.dirs,
          originDir: child.originDir,
        });
      }
    }
  }
  if (level.length > 0 && needed.length >= maxLibs) truncated = true;

  return { root, needed, truncated, maxDepth };
}

/**
 * Resolve the shared-library dependency closure of an already-cached local
 * ELF, PE or Mach-O binary: parse dependencies locally, expand rpath /
 * @rpath using the cached provenance, probe loader directories on the
 * remote host and fetch every resolvable dependency. With max_depth > 1
 * the walk continues into fetched dependencies (BFS, visited set, capped).
 * No extra bytes of the binary itself are read from the remote.
 */
export async function fetchDeps(
  session: SshSession,
  host: string,
  localPath: string,
  opts: { extraDirs?: string[]; skip?: string[]; maxBytes?: number; maxDepth?: number } = {},
): Promise<DepsResult> {
  assertHost(host);
  session.checkHost(host);
  if (typeof localPath !== 'string' || !localPath.startsWith('/')) {
    throw new SshError('INVALID_INPUT', `local_path must be absolute: ${JSON.stringify(localPath)}`);
  }
  const { root, needed, truncated, maxDepth } = await collectDependencies(session, host, localPath, opts);
  const counts = countByStatus(needed);
  return {
    host,
    binary: localPath,
    format: root.info.format,
    arch: root.info.arch,
    origin_dir: root.originDir,
    searched_dirs: root.dirs,
    max_depth: maxDepth,
    needed,
    counts,
    truncated,
  };
}

/**
 * Batch-fetch the files of a remote directory under two budgets: a file
 * count cap and a total byte cap. Files are collected with a bounded find
 * and fetched smallest-first so the byte budget admits as many files as
 * possible; over-budget files are reported as skipped.
 */
export async function fetchDir(
  session: SshSession,
  host: string,
  remotePath: string,
  opts: DirFetchOptions = {},
): Promise<DirFetchResult> {
  assertHost(host);
  session.checkHost(host);
  assertRemotePath(remotePath);
  const maxDepth = Math.min(10, Math.max(1, opts.maxDepth ?? 1));
  const maxFiles = Math.min(200, Math.max(1, opts.maxFiles ?? 20));
  const maxTotalBytes = Math.min(
    2 ** 40,
    Math.max(1, opts.maxTotalBytes ?? 256 * 1024 * 1024),
  );
  const timeoutS = Math.min(300, Math.max(1, opts.timeoutS ?? 60));

  const found = await find(session, host, remotePath, {
    pattern: opts.pattern,
    maxDepth,
    maxResults: Math.min(1000, maxFiles * 2),
    timeoutS,
  });
  const stats = await statMany(session, host, found.matches);
  const candidates = stats
    .map((s, i) => ({ path: found.matches[i], s }))
    .filter((e): e is { path: string; s: StatResult } => e.s !== null)
    .filter((e) => e.s.exists && e.s.type === 'file' && e.s.readable !== false)
    .sort((a, b) => (a.s.size ?? 0) - (b.s.size ?? 0));

  const files: DirFetchEntry[] = [];
  let fetched = 0;
  let total = 0;
  for (const { path: p, s } of candidates) {
    if (fetched >= maxFiles || total + (s.size ?? 0) > maxTotalBytes) {
      files.push({ remote_path: p, status: 'skipped', size: s.size });
      continue;
    }
    try {
      const r = await fetchFile(session, host, p, opts.maxBytes, undefined, s);
      const status = r.cache_hit ? 'cache_hit' : 'fetched';
      files.push({ remote_path: p, status, local_path: r.local_path, sha256: r.sha256, size: r.size });
      fetched++;
      total += r.size;
    } catch {
      files.push({ remote_path: p, status: 'skipped', size: s.size });
    }
  }
  return {
    host,
    path: remotePath,
    ...(opts.pattern ? { pattern: opts.pattern } : {}),
    files,
    counts: countByStatus(files),
    total_bytes: total,
    truncated: found.truncated,
  };
}

/**
 * Resolve symbol names imported by a cached local ELF, PE or Mach-O binary
 * against its dependency closure: fetch each dependency (loader-dir
 * candidates, cache-aware), parse its exports and return the first definition
 * with the owning library and its export address (ELF/Mach-O VA or PE RVA).
 */
export async function resolveSymbol(
  session: SshSession,
  host: string,
  localPath: string,
  symbols: string[],
  opts: { skip?: string[]; extraDirs?: string[]; maxBytes?: number; maxDepth?: number } = {},
): Promise<ResolveResult> {
  assertHost(host);
  session.checkHost(host);
  if (typeof localPath !== 'string' || !localPath.startsWith('/')) {
    throw new SshError('INVALID_INPUT', `local_path must be absolute: ${JSON.stringify(localPath)}`);
  }
  if (!Array.isArray(symbols) || symbols.length === 0 || symbols.length > 32) {
    throw new SshError('INVALID_INPUT', 'symbols must contain 1..32 names');
  }
  for (const s of symbols) {
    if (typeof s !== 'string' || s.length === 0 || /[\0\n\r]/.test(s)) {
      throw new SshError('INVALID_INPUT', `Invalid symbol name: ${JSON.stringify(s)}`);
    }
  }

  const { root, needed: searched } = await collectDependencies(session, host, localPath, opts);
  const symInfo = await parseBinarySymbols(localPath);
  const importedSet = new Set(symInfo.imports.map((s) => s.name));

  const counts = countByStatus(searched);

  const exportIndex = new Map<
    string,
    {
      library: string;
      library_local_path: string;
      library_sha256: string;
      address: string;
      address_kind: 'va' | 'rva';
      version?: string;
      size: number;
      kind: 'func' | 'object' | 'other';
    }
  >();
  const defaultExports = new Set<string>();
  // Parse the fetched libraries in parallel; the index is still built in
  // search order so the first definition (and default-version preference)
  // stays deterministic.
  const parsed = await mapLimit(
    searched.filter((lib) => lib.local_path),
    4,
    async (lib) => ({
      lib,
      localPath: lib.local_path!,
      ex: await parseBinarySymbols(lib.local_path!).catch(() => null),
    }),
  );
  for (const { lib, localPath, ex } of parsed) {
    if (!ex) continue;
    for (const e of ex.exports) {
      const existing = exportIndex.get(e.name);
      // Prefer the default version (`foo@@VER`) over non-default `foo@VER`.
      if (existing && !(e.version_default === true && !defaultExports.has(e.name))) continue;
      exportIndex.set(e.name, {
        library: lib.name,
        library_local_path: localPath,
        library_sha256: lib.sha256!,
        address: e.address,
        address_kind: ex.address_kind,
        ...(e.version ? { version: e.version } : {}),
        size: e.size,
        kind: e.kind,
      });
      if (e.version_default) defaultExports.add(e.name);
    }
  }

  const resolutions: SymbolResolution[] = symbols.map((name) => {
    const hit = exportIndex.get(name);
    return {
      name,
      imported: importedSet.has(name),
      resolved: Boolean(hit),
      ...(hit ?? {}),
    };
  });
  return { host, binary: localPath, format: root.info.format, symbols: resolutions, searched, counts };
}
