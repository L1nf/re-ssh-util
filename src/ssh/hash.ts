import { SshError } from '../util/errors.js';
import type { RemotePath } from '../util/paths.js';
import { buildPosixHashScript } from '../util/shell.js';
import { countByStatus } from './deps.js';
import { runKindChunks } from './query.js';
import type { SshSession } from './session.js';
import type { HashAlgorithm, HashEntry, HashResult } from './types.js';
import { buildHashScript } from './windows.js';

const DEFAULT_HASH_TIMEOUT_S = 120;

/**
 * Checksum remote files in batched round-trips (POSIX and Windows paths may
 * be mixed). Returns one entry per input path in input order. `timeoutS`
 * (default 120) bounds each chunk; large files need more time than a stat.
 */
export async function hashMany(
  session: SshSession,
  host: string,
  paths: string[],
  algorithm: HashAlgorithm = 'sha256',
  timeoutS = DEFAULT_HASH_TIMEOUT_S,
): Promise<HashResult> {
  session.checkHost(host);
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new SshError('INVALID_INPUT', 'paths must contain at least one entry');
  }

  const resolved = await Promise.all(paths.map((p) => session.remotePath(host, p)));
  const files = new Array<HashEntry>(paths.length);
  const chunks = await runKindChunks(
    session,
    host,
    resolved,
    timeoutS * 1000,
    'hash',
    (shellPaths, isWindows) =>
      isWindows ? buildHashScript(shellPaths, algorithm) : buildPosixHashScript(shellPaths, algorithm),
  );
  for (const { indexes, out } of chunks) {
    parseHashLines(out, indexes, resolved, files);
  }

  for (let i = 0; i < files.length; i++) {
    files[i] ??= { path: resolved[i].display, status: 'error', hash: null, size: null };
  }
  return { host, algorithm, files, counts: countByStatus(files) };
}

function parseHashLines(
  out: string,
  indexes: number[],
  resolved: RemotePath[],
  files: HashEntry[],
): void {
  for (const line of out.split('\n')) {
    if (!line.startsWith('__ARRE_HASH__')) continue;
    const [nRaw, hash, sizeRaw] = line.slice('__ARRE_HASH__'.length).split('|');
    const n = Number(nRaw);
    if (!Number.isInteger(n) || n < 0 || n >= indexes.length) continue;
    const at = indexes[n];
    if (hash === 'NOT_FOUND') {
      files[at] = { path: resolved[at].display, status: 'not_found', hash: null, size: null };
      continue;
    }
    const hex = /^[0-9a-f]+$/i.test(hash ?? '') ? hash.toLowerCase() : null;
    const size = Number(sizeRaw);
    files[at] = {
      path: resolved[at].display,
      status: hex ? 'hashed' : 'error',
      hash: hex,
      size: Number.isFinite(size) ? size : null,
    };
  }
}
