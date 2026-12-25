import fs from 'node:fs/promises';
import path from 'node:path';
import { SshError, assertLocalPath } from '../util/errors.js';
import { clampInt } from '../util/numeric.js';
import { globToRegExp, normalizeRemotePath, type RemotePath } from '../util/paths.js';
import { run } from '../util/run.js';
import { sha256File } from '../util/sha256.js';
import { buildPosixMkdirScript, sftpQuote } from '../util/shell.js';
import { countByStatus } from './deps.js';
import { hashMany } from './hash.js';
import { stat, statMany } from './query.js';
import type { SshSession } from './session.js';
import type {
  PushDirEntry,
  PushDirOptions,
  PushDirResult,
  PushOptions,
  PushResult,
  PushVerify,
} from './types.js';
import { buildMkdirScript, psCommand } from './windows.js';

function assertPushEnabled(session: SshSession): void {
  if (!session.pushEnabled()) {
    throw new SshError('PUSH_DISABLED', 'ssh_push is disabled (RE_SSH_UTIL_NO_PUSH=1)');
  }
}

/** "/" or "C:/" — a directory that needs no mkdir. */
function isFsRoot(dir: string): boolean {
  return dir === '/' || /^[A-Za-z]:\/$/.test(dir);
}

/** Directory part of a remote file path in shell form; null for a filesystem root. */
function remoteParent(rp: RemotePath): string | null {
  const dir = path.posix.dirname(rp.shell);
  if (isFsRoot(dir)) return null;
  return dir;
}

async function ensureRemoteDirs(session: SshSession, host: string, dirs: readonly string[]): Promise<void> {
  if (dirs.length === 0) return;
  const os = await session.detectOs(host);
  const cmd = os === 'windows' ? psCommand(buildMkdirScript(dirs)) : buildPosixMkdirScript(dirs);
  const res = await session.ssh(host, cmd, session.cmdTimeoutMs());
  if (res.code !== 0) throw session.sshFailure(host, res, 'mkdir');
}

/** Run one sftp batch; a `-`-prefixed command in the batch continues past errors. */
async function sftpBatch(session: SshSession, host: string, batch: string): Promise<void> {
  const res = await session.withSftp(host, () =>
    run(session.sftpBin, [...session.baseArgs, '-b', '-', host], {
      input: batch,
      timeoutMs: session.fetchTimeoutMs,
    }),
  );
  if (res.timedOut || res.code !== 0) throw session.sftpFailure(host, res, 'upload');
}

/**
 * Upload one local file over sftp. The remote parent directory is created
 * first (mkdir), then the transfer is verified by size or sha256 (verify).
 * overwrite=false skips an existing remote file.
 */
export async function pushFile(
  session: SshSession,
  host: string,
  localPath: string,
  remotePath: string,
  opts: PushOptions = {},
): Promise<PushResult> {
  session.checkHost(host);
  assertPushEnabled(session);
  assertLocalPath(localPath);
  const local = await fs.stat(localPath).catch(() => null);
  if (!local) throw new SshError('LOCAL_NOT_FOUND', `Local file not found: ${localPath}`);
  if (!local.isFile()) {
    throw new SshError('INVALID_INPUT', `local_path must be a file, not a directory: ${localPath}`);
  }

  let rp = await session.remotePath(host, remotePath);
  // A trailing slash addresses a directory: the remote name is the local base name.
  if (rp.display.endsWith('/')) rp = normalizeRemotePath(rp.display + path.basename(localPath))!;
  if (rp.display.endsWith('/')) {
    throw new SshError('INVALID_INPUT', `remote_path must reference a file: ${JSON.stringify(remotePath)}`);
  }

  const verify: PushVerify = opts.verify ?? 'size';
  if (opts.overwrite === false) {
    const existing = await stat(session, host, rp.display);
    if (existing.exists) {
      const skipped: PushResult = {
        host,
        local_path: localPath,
        remote_path: rp.display,
        size: local.size,
        status: 'skipped_exists',
        verify: 'none',
        remote_size: existing.size,
        duration_ms: 0,
        bytes_per_sec: 0,
      };
      await session.audit({
        tool: 'ssh_push',
        host,
        local_path: localPath,
        remote_path: rp.display,
        status: 'skipped_exists',
      });
      return skipped;
    }
  }

  if (opts.mkdir !== false) {
    const parent = remoteParent(rp);
    if (parent) await ensureRemoteDirs(session, host, [parent]);
  }

  const sha = verify === 'sha256' ? await sha256File(localPath) : undefined;
  const startedAt = Date.now();
  await sftpBatch(session, host, `put ${sftpQuote(localPath)} ${sftpQuote(rp.sftp)}\n`);
  const durationMs = Math.max(1, Date.now() - startedAt);

  let remoteSize: number | null = null;
  if (verify === 'sha256') {
    const entry = (await hashMany(session, host, [rp.display], 'sha256')).files[0];
    const remoteSha = entry?.hash;
    remoteSize = entry?.size ?? null;
    if (!remoteSha) {
      throw new SshError('VERIFY_FAILED', `Uploaded file is not readable on ${host}: ${rp.display}`, {
        host,
        remote_path: rp.display,
      });
    }
    if (remoteSha !== sha!.toLowerCase()) {
      throw new SshError('VERIFY_FAILED', `sha256 mismatch after upload to ${rp.display}`, {
        host,
        remote_path: rp.display,
        local_sha256: sha,
        remote_sha256: remoteSha,
      });
    }
  } else if (verify === 'size') {
    const st = await stat(session, host, rp.display);
    remoteSize = st.size;
    if (!st.exists) {
      throw new SshError('VERIFY_FAILED', `Uploaded file not found on ${host}: ${rp.display}`, {
        host,
        remote_path: rp.display,
      });
    }
    if (st.size !== local.size) {
      throw new SshError('VERIFY_FAILED', `Size mismatch after upload to ${rp.display}`, {
        host,
        remote_path: rp.display,
        local_size: local.size,
        remote_size: st.size,
      });
    }
  }

  const result: PushResult = {
    host,
    local_path: localPath,
    remote_path: rp.display,
    size: local.size,
    ...(sha ? { sha256: sha } : {}),
    status: 'uploaded',
    verify,
    remote_size: remoteSize,
    duration_ms: durationMs,
    bytes_per_sec: Math.round((local.size / durationMs) * 1000),
  };
  await session.audit({
    tool: 'ssh_push',
    host,
    local_path: localPath,
    remote_path: rp.display,
    size: local.size,
    verify,
  });
  return result;
}

interface LocalFile {
  rel: string;
  abs: string;
  size: number;
}

/** Depth-bounded local walk (maxDepth 1 = files directly in the root), glob on names. */
async function walkLocal(root: string, maxDepth: number, pattern?: string): Promise<LocalFile[]> {
  const matcher = pattern ? globToRegExp(pattern) : null;
  const out: LocalFile[] = [];
  const walk = async (dir: string, depth: number, rel: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.re-ssh-util' || entry.name === '.git') continue;
      const abs = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(abs, depth + 1, childRel);
        continue;
      }
      if (!entry.isFile() || (matcher && !matcher.test(entry.name))) continue;
      const st = await fs.stat(abs);
      out.push({ rel: childRel, abs, size: st.size });
    }
  };
  await walk(root, 1, '');
  return out;
}

/**
 * Upload the files of a local directory to a remote directory under a file
 * count and a total byte budget (smallest first). Remote parent directories
 * are created in one round-trip, all files go in one sftp batch, and every
 * target is stat'ed afterwards: uploaded / size_mismatch / failed.
 */
export async function pushDir(
  session: SshSession,
  host: string,
  localDir: string,
  remoteDir: string,
  opts: PushDirOptions = {},
): Promise<PushDirResult> {
  session.checkHost(host);
  assertPushEnabled(session);
  assertLocalPath(localDir, 'local_dir');
  const local = await fs.stat(localDir).catch(() => null);
  if (!local?.isDirectory()) {
    throw new SshError('LOCAL_NOT_FOUND', `Local directory not found: ${localDir}`);
  }
  const maxDepth = clampInt(opts.maxDepth, 3, 1, 10);
  const maxFiles = clampInt(opts.maxFiles, 50, 1, 500);
  const maxTotalBytes = clampInt(opts.maxTotalBytes, 256 * 1024 * 1024, 1, 2 ** 40);

  const rp = await session.remotePath(host, remoteDir);
  const trim = (s: string) => (s.endsWith('/') ? s.slice(0, -1) : s);
  const displayBase = trim(rp.display);
  const shellBase = trim(rp.shell);
  const sftpBase = trim(rp.sftp);

  const found = (await walkLocal(localDir, maxDepth, opts.pattern)).sort((a, b) => a.size - b.size);
  const files: PushDirEntry[] = [];
  const admitted: LocalFile[] = [];
  let total = 0;
  for (const f of found) {
    if (admitted.length >= maxFiles || total + f.size > maxTotalBytes) {
      files.push({ local_path: f.abs, remote_path: `${displayBase}/${f.rel}`, status: 'skipped', size: f.size });
      continue;
    }
    admitted.push(f);
    total += f.size;
  }

  const startedAt = Date.now();
  let upload = admitted;
  if (opts.overwrite === false && upload.length > 0) {
    const targets = upload.map((f) => `${displayBase}/${f.rel}`);
    const existing = await statMany(session, host, targets);
    upload = upload.filter((f, i) => {
      if (!existing[i]?.exists) return true;
      total -= f.size;
      files.push({ local_path: f.abs, remote_path: targets[i], status: 'skipped_exists', size: f.size });
      return false;
    });
  }

  if (upload.length > 0) {
    const dirs = new Set<string>([shellBase]);
    for (const f of upload) dirs.add(path.posix.dirname(`${shellBase}/${f.rel}`));
    await ensureRemoteDirs(
      session,
      host,
      [...dirs].filter((d) => !isFsRoot(d)),
    );
    const batch =
      upload.map((f) => `-put ${sftpQuote(f.abs)} ${sftpQuote(`${sftpBase}/${f.rel}`)}`).join('\n') + '\n';
    await sftpBatch(session, host, batch);

    const targets = upload.map((f) => `${displayBase}/${f.rel}`);
    const stats = await statMany(session, host, targets);
    upload.forEach((f, i) => {
      const s = stats[i];
      const status: PushDirEntry['status'] = !s?.exists ? 'failed' : s.size !== f.size ? 'size_mismatch' : 'uploaded';
      files.push({
        local_path: f.abs,
        remote_path: targets[i],
        status,
        size: f.size,
        ...(s ? { remote_size: s.size } : {}),
      });
    });
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  await session.audit({
    tool: 'ssh_push_dir',
    host,
    local_dir: localDir,
    remote_dir: displayBase,
    files: upload.length,
    bytes: total,
    duration_ms: durationMs,
  });
  return {
    host,
    local_dir: localDir,
    remote_dir: displayBase,
    ...(opts.pattern ? { pattern: opts.pattern } : {}),
    files,
    counts: countByStatus(files),
    total_bytes: total,
    duration_ms: durationMs,
  };
}
