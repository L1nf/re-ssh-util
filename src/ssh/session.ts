import fsSync from 'node:fs';
import path from 'node:path';
import type { ArtifactStore } from '../cache/store.js';
import { SshError, assertHost, excerpt } from '../util/errors.js';
import { normalizeRemotePath, type RemotePath } from '../util/paths.js';
import { run, type RunResult } from '../util/run.js';
import type { ProbeResult, SshClientOptions } from './types.js';
import { psCommand } from './windows.js';

export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_FETCH_TIMEOUT_MS = 110_000;

export function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Shared transport + cache context for the query/fetch/deps modules: ssh/sftp
 * binaries, ControlMaster args, per-host OS cache, host allowlist and error
 * mapping. `SshClient` is a thin facade over this session.
 */
export class SshSession {
  readonly sshBin: string;
  readonly sftpBin: string;
  readonly connectTimeoutS: number;
  readonly fetchTimeoutMs: number;
  readonly defaultMaxBytes: number;
  readonly baseArgs: string[];
  readonly #osCache = new Map<string, 'posix' | 'windows'>();

  constructor(
    readonly store: ArtifactStore,
    opts: SshClientOptions = {},
  ) {
    this.sshBin = opts.sshBin ?? process.env.RE_SSH_UTIL_SSH ?? 'ssh';
    this.sftpBin = opts.sftpBin ?? process.env.RE_SSH_UTIL_SFTP ?? 'sftp';
    this.connectTimeoutS =
      opts.connectTimeoutS ?? envInt('RE_SSH_UTIL_CONNECT_TIMEOUT', 10, 1, 120);
    this.fetchTimeoutMs =
      opts.fetchTimeoutMs ?? envInt('RE_SSH_UTIL_FETCH_TIMEOUT_MS', DEFAULT_FETCH_TIMEOUT_MS, 1000, 24 * 3600 * 1000);
    this.defaultMaxBytes =
      opts.defaultMaxBytes ?? envInt('RE_SSH_UTIL_MAX_BYTES', DEFAULT_MAX_BYTES, 1, 2 ** 40);
    this.baseArgs = [
      '-o',
      'BatchMode=yes',
      '-o',
      `ConnectTimeout=${this.connectTimeoutS}`,
      '-o',
      'StrictHostKeyChecking=accept-new',
    ];
    // Multiplex every ssh/sftp call onto one persistent connection per host.
    // Without it, parallel candidate probing hits sshd MaxStartups throttling.
    // ControlPath must stay under the OS sun_path limit (104 bytes on macOS).
    if (process.env.RE_SSH_UTIL_NO_CONTROL !== '1') {
      const controlDir = this.store.socketsDir;
      // A long data root can push the socket path past sun_path; skip
      // multiplexing instead of writing sockets outside the data root.
      if (controlDir.length + 48 <= 100) {
        try {
          fsSync.mkdirSync(controlDir, { recursive: true });
          this.baseArgs.push(
            '-o',
            'ControlMaster=auto',
            '-o',
            `ControlPath=${controlDir}/cm-%r@%h-%p`,
            '-o',
            'ControlPersist=120s',
          );
        } catch {
          /* socket dir unavailable: fall back to per-call connections */
        }
      }
    }
  }

  cmdTimeoutMs(): number {
    return (this.connectTimeoutS + 15) * 1000;
  }

  /** Per-host remote OS: windows remotes run PowerShell instead of POSIX sh. */
  async detectOs(host: string): Promise<'posix' | 'windows'> {
    const cached = this.#osCache.get(host);
    if (cached) return cached;
    // `uname -s` exists on every POSIX remote. On Windows OpenSSH it fails
    // (cmd has no uname), and `ver` runs via ||; PS-core default shells also
    // lack uname, so fall through to an explicit PowerShell probe.
    let os: 'posix' | 'windows' = 'posix';
    const uname = await run(this.sshBin, [...this.baseArgs, host, 'uname -s'], {
      timeoutMs: this.cmdTimeoutMs(),
    });
    if (uname.code === 0 && /^(Linux|Darwin|FreeBSD|OpenBSD|NetBSD|SunOS|AIX)/.test(uname.stdout.trim())) {
      os = 'posix';
    } else {
      const echo = await run(
        this.sshBin,
        [...this.baseArgs, host, psCommand("'__ARRE_WIN__'")],
        { timeoutMs: this.cmdTimeoutMs() },
      );
      os = echo.code === 0 && echo.stdout.includes('__ARRE_WIN__') ? 'windows' : 'posix';
    }
    this.#osCache.set(host, os);
    return os;
  }

  /** Normalize + validate a remote path and branch it by remote OS. */
  async remotePath(host: string, p: string): Promise<RemotePath> {
    const norm = normalizeRemotePath(p);
    if (!norm) {
      throw new SshError(
        'INVALID_INPUT',
        `Remote path must be absolute (POSIX /path, Windows C:/x or /C:/x): ${JSON.stringify(p)}`,
      );
    }
    // Windows paths stay drive-form regardless of the remote OS guess, but a
    // POSIX path against a Windows host is a caller mistake worth catching.
    const os = await this.detectOs(host);
    if (os === 'windows' && norm.kind === 'posix' && norm.display !== '/') {
      throw new SshError(
        'INVALID_INPUT',
        `Host ${host} is Windows; use drive-letter paths (C:/x or /C:/x), got ${JSON.stringify(p)}`,
      );
    }
    return norm;
  }

  /**
   * Optional host allowlist: <cache root>/hosts.json (a string array, or
   * {"allow": [...]}) wins; otherwise RE_SSH_UTIL_HOSTS (comma-separated);
   * with neither, every host alias is allowed.
   */
  allowedHosts(): string[] | null {
    try {
      const raw = fsSync.readFileSync(path.join(this.store.root, 'hosts.json'), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed) ? parsed : (parsed as { allow?: unknown } | null)?.allow;
      if (Array.isArray(list)) {
        const hosts = list.filter((h): h is string => typeof h === 'string' && h.length > 0);
        if (hosts.length > 0) return hosts;
      }
    } catch {
      /* no or unreadable hosts.json */
    }
    const envList = process.env.RE_SSH_UTIL_HOSTS;
    if (envList) {
      const hosts = envList.split(',').map((s) => s.trim()).filter(Boolean);
      if (hosts.length > 0) return hosts;
    }
    return null;
  }

  checkHost(host: string): void {
    const list = this.allowedHosts();
    if (list && !list.includes(host)) {
      throw new SshError(
        'HOST_NOT_ALLOWED',
        `Host ${JSON.stringify(host)} is not in the allowlist (${this.store.root}/hosts.json or RE_SSH_UTIL_HOSTS)`,
        { allowed: list },
      );
    }
  }

  async ssh(host: string, remoteCmd: string, timeoutMs: number): Promise<RunResult> {
    const res = await run(this.sshBin, [...this.baseArgs, host, remoteCmd], { timeoutMs });
    if (res.timedOut) {
      throw new SshError(
        'TIMEOUT',
        `SSH command timed out after ${Math.round(timeoutMs / 1000)}s on host ${host}`,
        { host, stderr: excerpt(res.stderr) },
      );
    }
    return res;
  }

  sshFailure(host: string, res: RunResult, context: string): SshError {
    const err = excerpt(res.stderr);
    if (res.code === 255) {
      if (/permission denied/i.test(err)) {
        return new SshError('AUTH_FAILED', `Authentication failed for host ${host} (${context})`, {
          host,
          stderr: err,
        });
      }
      if (/host key verification failed|has changed|offending key/i.test(err)) {
        return new SshError('HOST_KEY_REJECTED', `Host key rejected for ${host} (${context})`, {
          host,
          stderr: err,
        });
      }
      if (
        /could not resolve hostname|no route to host|connection refused|connection timed out|connection reset|network is unreachable|operation timed out|broken pipe/i.test(
          err,
        )
      ) {
        return new SshError('HOST_UNREACHABLE', `Cannot reach host ${host} (${context})`, {
          host,
          stderr: err,
        });
      }
      return new SshError('HOST_UNREACHABLE', `SSH connection to ${host} failed (${context})`, {
        host,
        stderr: err,
      });
    }
    return new SshError(
      'REMOTE_ERROR',
      `Remote command failed on ${host} (${context}), exit=${res.code}`,
      { stderr: err },
    );
  }

  async probe(host: string): Promise<ProbeResult> {
    assertHost(host);
    this.checkHost(host);
    // `echo` works under POSIX sh, cmd.exe and PowerShell alike; `true` is
    // POSIX-only and made Windows remotes look unreachable.
    const res = await run(this.sshBin, [...this.baseArgs, host, 'echo __ARRE_OK__'], {
      timeoutMs: this.cmdTimeoutMs(),
    });
    if (res.timedOut) {
      return {
        host,
        ssh_ok: false,
        sftp_ok: false,
        error: { code: 'TIMEOUT', message: `SSH connection to ${host} timed out` },
      };
    }
    if (res.code !== 0) {
      const err = this.sshFailure(host, res, 'probe');
      return {
        host,
        ssh_ok: false,
        sftp_ok: false,
        error: { code: err.code, message: err.message },
      };
    }
    const sftpRes = await run(this.sftpBin, [...this.baseArgs, '-b', '-', host], {
      input: 'pwd\n',
      timeoutMs: this.cmdTimeoutMs(),
    });
    if (sftpRes.timedOut || sftpRes.code !== 0) {
      return {
        host,
        ssh_ok: true,
        sftp_ok: false,
        error: {
          code: 'SFTP_ERROR',
          message: `sftp subsystem unavailable on ${host}: ${excerpt(sftpRes.stderr) || 'timed out'}`,
        },
      };
    }
    return { host, ssh_ok: true, sftp_ok: true };
  }
}
