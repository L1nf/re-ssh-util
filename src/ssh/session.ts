import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SshError, assertHost, excerpt } from '../util/errors.js';
import { normalizeRemotePath, type RemotePath } from '../util/paths.js';
import { run, type RunResult } from '../util/run.js';
import { KeyedSemaphores } from '../util/semaphore.js';
import type { ProbeResult, SshClientOptions } from './types.js';
import { psCommand } from './windows.js';

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 110_000;

export function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Shared transport context for the query/fetch/deps modules: ssh/sftp
 * binaries, ControlMaster args, per-host OS and home-directory caches, host
 * allowlist and error mapping. It holds no artifact storage; callers pass the
 * project's ArtifactStore explicitly.
 */
export class SshSession {
  readonly sshBin: string;
  readonly sftpBin: string;
  readonly connectTimeoutS: number;
  readonly fetchTimeoutMs: number;
  readonly defaultMaxBytes: number;
  readonly sftpParallel: number;
  readonly baseArgs: string[];
  readonly #osCache = new Map<string, Promise<'posix' | 'windows'>>();
  readonly #homeCache = new Map<string, Promise<string>>();
  readonly #sftpLocks: KeyedSemaphores;

  constructor(opts: SshClientOptions = {}) {
    this.sshBin = opts.sshBin ?? process.env.RE_SSH_UTIL_SSH ?? 'ssh';
    this.sftpBin = opts.sftpBin ?? process.env.RE_SSH_UTIL_SFTP ?? 'sftp';
    this.connectTimeoutS =
      opts.connectTimeoutS ?? envInt('RE_SSH_UTIL_CONNECT_TIMEOUT', 10, 1, 120);
    this.fetchTimeoutMs =
      opts.fetchTimeoutMs ?? envInt('RE_SSH_UTIL_FETCH_TIMEOUT_MS', DEFAULT_FETCH_TIMEOUT_MS, 1000, 24 * 3600 * 1000);
    this.defaultMaxBytes =
      opts.defaultMaxBytes ?? envInt('RE_SSH_UTIL_MAX_BYTES', DEFAULT_MAX_BYTES, 1, 2 ** 40);
    // sftp transfers to one host share a single multiplexed connection;
    // running them one at a time keeps OpenSSH channel handling predictable.
    this.sftpParallel = envInt('RE_SSH_UTIL_MAX_PARALLEL', 1, 1, 8);
    this.#sftpLocks = new KeyedSemaphores(this.sftpParallel);
    this.baseArgs = [
      '-o',
      'BatchMode=yes',
      '-o',
      `ConnectTimeout=${this.connectTimeoutS}`,
      '-o',
      'StrictHostKeyChecking=accept-new',
    ];
    // Multiplex every ssh/sftp call onto one persistent connection per host;
    // without it, parallel candidate probing hits sshd MaxStartups throttling.
    // Sockets are runtime state, not project data: the OS temp dir keeps them
    // out of the project and ControlPath under sun_path limits.
    if (process.env.RE_SSH_UTIL_NO_CONTROL !== '1') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
      const socketsDir = path.join(os.tmpdir(), `re-ssh-util-${uid}`, 'sockets');
      if (socketsDir.length + 48 <= 100) {
        try {
          fsSync.mkdirSync(socketsDir, { recursive: true });
          this.baseArgs.push(
            '-o',
            'ControlMaster=auto',
            '-o',
            `ControlPath=${socketsDir}/cm-%r@%h-%p`,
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

  /** Serialize sftp transfers per host (RE_SSH_UTIL_MAX_PARALLEL, default 1). */
  withSftp<T>(host: string, fn: () => Promise<T>): Promise<T> {
    return this.#sftpLocks.get(host).run(fn);
  }

  execEnabled(): boolean {
    return process.env.RE_SSH_UTIL_NO_EXEC !== '1';
  }

  pushEnabled(): boolean {
    return process.env.RE_SSH_UTIL_NO_PUSH !== '1';
  }

  /** Per-host remote OS: windows remotes run PowerShell instead of POSIX sh. */
  async detectOs(host: string): Promise<'posix' | 'windows'> {
    // Cache the promise, not the result: a caller resolving many paths at once
    // would otherwise start one probe per path before the first one settles.
    let probe = this.#osCache.get(host);
    if (!probe) {
      probe = this.probeOs(host);
      this.#osCache.set(host, probe);
    }
    return probe;
  }

  private async probeOs(host: string): Promise<'posix' | 'windows'> {
    // `uname -s` exists on every POSIX remote. On Windows OpenSSH it fails
    // (cmd has no uname), and `ver` runs via ||; PS-core default shells also
    // lack uname, so fall through to an explicit PowerShell probe.
    const uname = await run(this.sshBin, [...this.baseArgs, host, 'uname -s'], {
      timeoutMs: this.cmdTimeoutMs(),
    });
    if (uname.code === 0 && /^(Linux|Darwin|FreeBSD|OpenBSD|NetBSD|SunOS|AIX)/.test(uname.stdout.trim())) {
      return 'posix';
    }
    const echo = await run(
      this.sshBin,
      [...this.baseArgs, host, psCommand("'__ARRE_WIN__'")],
      { timeoutMs: this.cmdTimeoutMs() },
    );
    return echo.code === 0 && echo.stdout.includes('__ARRE_WIN__') ? 'windows' : 'posix';
  }

  /** Absolute home directory of the remote user (cached per host). */
  remoteHome(host: string): Promise<string> {
    let probe = this.#homeCache.get(host);
    if (!probe) {
      probe = this.probeHome(host);
      this.#homeCache.set(host, probe);
    }
    return probe;
  }

  private async probeHome(host: string): Promise<string> {
    const os = await this.detectOs(host);
    const cmd =
      os === 'windows' ? psCommand("'__ARRE_HOME__' + $HOME") : `printf '__ARRE_HOME__%s' "$HOME"`;
    const res = await this.ssh(host, cmd, this.cmdTimeoutMs());
    if (res.code !== 0) throw this.sshFailure(host, res, 'home');
    const raw = res.stdout.match(/__ARRE_HOME__(.*)/)?.[1]?.trim();
    const norm = raw ? normalizeRemotePath(raw) : null;
    if (!norm) {
      throw new SshError('REMOTE_ERROR', `Cannot determine the home directory on ${host}`, { host });
    }
    return norm.display;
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

  /** Optional host allowlist from RE_SSH_UTIL_HOSTS (comma-separated); unset means every alias is allowed. */
  allowedHosts(): string[] | null {
    const envList = process.env.RE_SSH_UTIL_HOSTS;
    if (!envList) return null;
    const hosts = envList.split(',').map((s) => s.trim()).filter(Boolean);
    return hosts.length > 0 ? hosts : null;
  }

  checkHost(host: string): void {
    assertHost(host);
    const list = this.allowedHosts();
    if (list && !list.includes(host)) {
      throw new SshError(
        'HOST_NOT_ALLOWED',
        `Host ${JSON.stringify(host)} is not in the allowlist (RE_SSH_UTIL_HOSTS)`,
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

  /** stderr patterns shared by ssh and sftp failures; null when unremarkable. */
  private stderrFailure(host: string, res: RunResult, context: string): SshError | null {
    const err = excerpt(res.stderr);
    if (/no such file or directory|not found/i.test(err)) {
      return new SshError('REMOTE_NOT_FOUND', `Path not found on ${host} (${context})`, { host, stderr: err });
    }
    if (/permission denied/i.test(err)) {
      return new SshError('PERMISSION_DENIED', `Permission denied on ${host} (${context})`, {
        host,
        stderr: err,
      });
    }
    return null;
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
    const mapped = this.stderrFailure(host, res, context);
    if (mapped) return mapped;
    return new SshError(
      'REMOTE_ERROR',
      `Remote command failed on ${host} (${context}), exit=${res.code}`,
      { stderr: err },
    );
  }

  /** Map an sftp exit: timeout, stderr patterns, else SFTP_ERROR. */
  sftpFailure(host: string, res: RunResult, context: string): SshError {
    if (res.timedOut) {
      return new SshError('TIMEOUT', `sftp ${context} on ${host} timed out`, { host });
    }
    return this.stderrFailure(host, res, context) ?? new SshError('SFTP_ERROR', `sftp ${context} failed on ${host}`, {
      host,
      stderr: excerpt(res.stderr),
    });
  }

  async probe(host: string): Promise<ProbeResult> {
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
    const sftpRes = await this.withSftp(host, () =>
      run(this.sftpBin, [...this.baseArgs, '-b', '-', host], {
        input: 'pwd\n',
        timeoutMs: this.cmdTimeoutMs(),
      }),
    );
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
