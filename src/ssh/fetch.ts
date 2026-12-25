import fs from 'node:fs/promises';
import path from 'node:path';
import type { ArtifactStore } from '../cache/store.js';
import { mapLimit } from '../util/async.js';
import { detectCompression, decompressToFile } from '../util/decompress.js';
import { SshError } from '../util/errors.js';
import { normalizeDestDir, normalizeRemotePath, type RemotePath } from '../util/paths.js';
import { run } from '../util/run.js';
import { sha256File } from '../util/sha256.js';
import { sftpQuote } from '../util/shell.js';
import { stat, statMany } from './query.js';
import { envInt, type SshSession } from './session.js';
import type { FetchOptions, FetchResult, ProgressFn, StatResult } from './types.js';

/**
 * Fetch a remote file. `remotePathOrCandidates` is either one absolute path
 * or an ordered list of candidates; all candidates are probed with one
 * batched ssh_stat round-trip per path kind and the first existing file in
 * list order wins.
 * Missing candidates fall through, any other error fails fast.
 * `destDir` places the artifact under src/<destDir>/ instead of src/.
 */
export async function fetchFile(
  session: SshSession,
  store: ArtifactStore,
  host: string,
  remotePathOrCandidates: string | string[],
  opts: FetchOptions & { knownStat?: StatResult } = {},
): Promise<FetchResult> {
  session.checkHost(host);
  const destDir = normalizeDestDir(opts.destDir);
  const candidates = Array.isArray(remotePathOrCandidates)
    ? remotePathOrCandidates
    : [remotePathOrCandidates];

  const probeErrors: unknown[] = [];
  // A caller that just batched-stat'ed the path (fetchDir) can hand the
  // result over and skip a second probe round-trip.
  const probes =
    opts.knownStat !== undefined && candidates.length === 1
      ? [{ path: candidates[0], stat: opts.knownStat }]
      : await probeCandidates(session, host, candidates, probeErrors);

  let unreadable: SshError | null = null;
  let chosen: { path: string; stat: StatResult } | null = null;
  for (const probe of probes) {
    const s = probe.stat;
    if (!s || !s.exists || s.type === 'directory') continue;
    if (s.readable === false) {
      unreadable ??= new SshError('PERMISSION_DENIED', `Remote file is not readable: ${probe.path}`, {
        host,
      });
      continue;
    }
    chosen = { path: probe.path, stat: s };
    break;
  }
  const tried = candidates.slice();
  if (!chosen) {
    if (unreadable) throw unreadable;
    if (probeErrors.length > 0) throw probeErrors[0];
    throw new SshError('REMOTE_NOT_FOUND', `No candidate path exists on ${host}`, {
      host,
      tried,
    });
  }

  const result = await fetchResolved(session, store, host, chosen.path, chosen.stat, {
    maxBytes: opts.maxBytes,
    onProgress: opts.onProgress,
    destDir,
  });
  return {
    ...result,
    project_dir: store.root,
    ...(destDir ? { dest_dir: destDir } : {}),
    resolved_via: candidates.length > 1 ? 'candidates' : 'path',
    tried,
  };
}

/**
 * Probe every candidate with one batched `stat` round-trip per path kind
 * (dependency closures probe 5–8 loader dirs at once). A batch failure or an
 * entirely unparseable batch falls back to individual probes so per-candidate
 * error semantics stay identical to the one-ssh-per-path path.
 */
async function probeCandidates(
  session: SshSession,
  host: string,
  candidates: string[],
  probeErrors: unknown[],
): Promise<Array<{ path: string; stat: StatResult | null }>> {
  try {
    const stats = await statMany(session, host, candidates);
    // All-null means the remote answered garbage: re-probe individually so
    // the real REMOTE_ERROR surfaces instead of a misleading NOT_FOUND.
    if (stats.every((s) => s === null)) throw new Error('batched stat returned no parseable result');
    return candidates.map((p, i) => ({ path: p, stat: stats[i] }));
  } catch {
    return mapLimit(candidates, 4, async (p) => {
      try {
        return { path: p, stat: await stat(session, host, p) };
      } catch (err) {
        probeErrors.push(err);
        return { path: p, stat: null };
      }
    });
  }
}

async function fetchResolved(
  session: SshSession,
  store: ArtifactStore,
  host: string,
  remotePath: string,
  st: StatResult,
  opts: FetchOptions,
): Promise<Omit<FetchResult, 'project_dir' | 'resolved_via' | 'tried'>> {
  const rp = normalizeRemotePath(remotePath);
  if (!rp) {
    throw new SshError('INVALID_INPUT', `Remote path must be absolute: ${JSON.stringify(remotePath)}`);
  }
  const displayPath = rp.display;
  const fileName = path.posix.basename(rp.shell);
  if (!fileName || displayPath.endsWith('/')) {
    throw new SshError('INVALID_INPUT', `Remote path must reference a file, not a directory: ${displayPath}`);
  }

  const limit = opts.maxBytes ?? session.defaultMaxBytes;
  if (st.size != null && st.size > limit) {
    throw new SshError('TOO_LARGE', `Remote file is ${st.size} bytes, exceeding the limit of ${limit} bytes`, {
      host,
      size: st.size,
      max_bytes: limit,
    });
  }

  const hit = await cacheHit(store, host, displayPath, fileName, st, opts.destDir);
  if (hit) return hit;

  const { tmpPath, actualSize, durationMs, resumed } = await downloadFile(
    session,
    store,
    host,
    rp,
    fileName,
    limit,
    st.size ?? null,
    opts.onProgress,
  );

  const sha = await sha256File(tmpPath);
  const { localPath, metadata } = await store.importFile(tmpPath, {
    sha256: sha,
    target: host,
    remote_path: displayPath,
    size: actualSize,
    mtime: st.mtime ?? 0,
    fileName,
  }, { destDir: opts.destDir });
  await fs.rm(path.dirname(tmpPath), { recursive: true, force: true }).catch(() => {});
  const dec = await maybeDecompress(
    store,
    localPath,
    fileName,
    host,
    displayPath,
    st.mtime ?? 0,
    sha,
    actualSize,
    opts.destDir,
  );
  return {
    target: host,
    remote_path: displayPath,
    local_path: localPath,
    sha256: sha,
    size: actualSize,
    cache_hit: false,
    remote_mtime: st.mtime,
    fetched_at: metadata.fetched_at,
    duration_ms: durationMs,
    bytes_per_sec: Math.round((actualSize / durationMs) * 1000),
    resumed,
    ...(dec ?? {}),
  };
}

/**
 * Return a cached fetch result when size+mtime still match, else null. With a
 * dest_dir, a copy that lives elsewhere under src/ is copied into place
 * (no download) and the index entry follows it.
 */
async function cacheHit(
  store: ArtifactStore,
  host: string,
  displayPath: string,
  fileName: string,
  st: StatResult,
  destDir?: string,
): Promise<Omit<FetchResult, 'project_dir' | 'resolved_via' | 'tried'> | null> {
  const entry = await store.lookup(host, displayPath);
  if (
    !entry ||
    st.size == null ||
    entry.size !== st.size ||
    st.mtime == null ||
    entry.mtime !== st.mtime
  ) {
    return null;
  }
  let existingRel = await store.hasArtifact(entry.sha256);
  if (!existingRel) return null;
  if (destDir !== undefined) {
    const placed = await store.ensurePlacement(entry.sha256, fileName, destDir);
    existingRel = placed;
    if (placed !== entry.src_path) {
      await store.updateEntry(host, displayPath, (e) => {
        e.src_path = placed;
      });
    }
  }
  const existing = path.join(store.root, existingRel);
  const base = {
    target: host,
    remote_path: displayPath,
    cache_hit: true as const,
    remote_mtime: st.mtime,
    fetched_at: entry.fetched_at,
    ...(destDir ? { dest_dir: destDir } : {}),
  };

  const meta = await store.readMetadata(entry.sha256);
  const link = meta?.decompressed;
  if (link) {
    const dPathRel =
      destDir !== undefined
        ? await store.ensurePlacement(link.sha256, link.file_name, destDir)
        : await store.hasArtifact(link.sha256);
    const dPath = dPathRel ? path.join(store.root, dPathRel) : undefined;
    if (dPath) {
      return {
        ...base,
        local_path: dPath,
        sha256: link.sha256,
        size: (await fs.stat(dPath)).size,
        decompressed: true,
        decompress_format: (meta?.file_name ?? fileName).match(/\.(gz|xz|zst|bz2)$/i)?.[1],
        compressed_local_path: existing,
        compressed_sha256: entry.sha256,
        compressed_size: entry.size,
      };
    }
  }
  const dec = await maybeDecompress(
    store,
    existing,
    fileName,
    host,
    displayPath,
    st.mtime ?? 0,
    entry.sha256,
    entry.size,
    destDir,
  );
  return {
    ...base,
    local_path: existing,
    sha256: entry.sha256,
    size: entry.size,
    ...(dec ?? {}),
  };
}

/** Resumable sftp download into a per host+path partial dir. */
async function downloadFile(
  session: SshSession,
  store: ArtifactStore,
  host: string,
  rp: RemotePath,
  fileName: string,
  limit: number,
  totalBytes: number | null,
  onProgress?: ProgressFn,
): Promise<{ tmpPath: string; actualSize: number; durationMs: number; resumed: boolean }> {
  // Resumable download: the partial lives in a stable per host+path dir and
  // survives failed attempts (sftp `get -a` resumes it next time); it is
  // removed only after a verified import.
  const partialDir = store.partialDir(host, rp.display);
  await fs.mkdir(partialDir, { recursive: true });
  const tmpPath = path.join(partialDir, fileName);
  let resumed = false;
  let startBytes = 0;
  try {
    const pre = await fs.stat(tmpPath);
    if (pre.size > 0) {
      resumed = true;
      startBytes = pre.size;
    }
  } catch {
    /* fresh download */
  }
  // Eager start + completion ticks guarantee progress subscribers hear from
  // every transfer even when it finishes faster than the polling interval.
  onProgress?.(startBytes, totalBytes);
  const startedAt = Date.now();

  let poller: NodeJS.Timeout | undefined;
  if (onProgress) {
    poller = setInterval(() => {
      fs.stat(tmpPath)
        .then((s) => onProgress(s.size, totalBytes))
        .catch(() => {});
    }, 750);
    poller.unref?.();
  }

  try {
    const batch = `get -a ${sftpQuote(rp.sftp)} ${sftpQuote(tmpPath)}\n`;
    const res = await session.withSftp(host, () =>
      run(session.sftpBin, [...session.baseArgs, '-b', '-', host], {
        input: batch,
        timeoutMs: session.fetchTimeoutMs,
      }),
    );
    if (res.timedOut || res.code !== 0) throw session.sftpFailure(host, res, `download ${rp.display}`);

    const actual = await fs.stat(tmpPath);
    if (actual.size > limit) {
      await fs.rm(partialDir, { recursive: true, force: true }).catch(() => {});
      throw new SshError(
        'TOO_LARGE',
        `Downloaded file is ${actual.size} bytes, exceeding the limit of ${limit} bytes`,
        { host, remote_path: rp.display, size: actual.size, max_bytes: limit },
      );
    }
    const durationMs = Math.max(1, Date.now() - startedAt);
    onProgress?.(actual.size, actual.size);
    return {
      tmpPath,
      actualSize: actual.size,
      durationMs,
      resumed,
    };
  } finally {
    if (poller) clearInterval(poller);
  }
}

/**
 * Auto-decompress a fetched artifact when its magic bytes identify a
 * supported format (gzip/xz/zstd/bzip2). The compressed original stays in
 * the cache; the returned fields redirect local_path/sha256/size to the
 * decompressed copy. Returns null when not compressed; a failed
 * decompression returns only the error field.
 */
async function maybeDecompress(
  store: ArtifactStore,
  compressedPath: string,
  fileName: string,
  host: string,
  remotePath: string,
  mtime: number,
  compressedSha: string,
  compressedSize: number,
  destDir?: string,
): Promise<Partial<FetchResult> | null> {
  if (process.env.RE_SSH_UTIL_NO_DECOMPRESS === '1') return null;
  let spec;
  try {
    const fh = await fs.open(compressedPath, 'r');
    try {
      const head = Buffer.alloc(6);
      await fh.read(head, 0, 6, 0);
      spec = detectCompression(head);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
  if (!spec) return null;

  const outName = fileName.replace(/\.(gz|xz|zst|bz2)$/i, '') || `${fileName}.out`;
  const tmp = await store.tmpFile('dec');
  try {
    const timeoutMs = envInt('RE_SSH_UTIL_DECOMPRESS_TIMEOUT_MS', 180_000, 1000, 24 * 3600 * 1000);
    const maxDecompressed = envInt(
      'RE_SSH_UTIL_MAX_DECOMPRESSED_BYTES',
      2 * 1024 * 1024 * 1024,
      1024 * 1024,
      2 ** 40,
    );
    const { ok, stderr } = await decompressToFile(
      spec.bin,
      compressedPath,
      tmp,
      timeoutMs,
      maxDecompressed,
    );
    if (!ok) {
      return { decompress_error: `${spec.bin} failed: ${stderr || 'no output'}` };
    }
    const dstat = await fs.stat(tmp);
    const dsha = await sha256File(tmp);
    const { localPath: dPath } = await store.importFile(
      tmp,
      {
        sha256: dsha,
        target: host,
        remote_path: remotePath,
        size: dstat.size,
        mtime,
        fileName: outName,
      },
      { updateIndex: false, destDir },
    );
    await store.setDerivedFrom(dsha, { sha256: compressedSha, file_name: fileName });
    await store.setDecompressed(compressedSha, { sha256: dsha, file_name: outName });
    return {
      local_path: dPath,
      sha256: dsha,
      size: dstat.size,
      decompressed: true,
      decompress_format: spec.ext.slice(1),
      compressed_local_path: compressedPath,
      compressed_sha256: compressedSha,
      compressed_size: compressedSize,
    };
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}
