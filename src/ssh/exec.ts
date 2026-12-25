import type { ArtifactStore } from '../cache/store.js';
import { SshError } from '../util/errors.js';
import { clampInt } from '../util/numeric.js';
import { shQuote } from '../util/shell.js';
import { run } from '../util/run.js';
import type { SshSession } from './session.js';
import type { ExecOptions, ExecResult } from './types.js';
import { psCommand, psLiteral } from './windows.js';

const DEFAULT_EXEC_TIMEOUT_S = 60;
const MAX_EXEC_TIMEOUT_S = 600;
const DEFAULT_EXEC_OUTPUT_BYTES = 256 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_EXEC_STDERR_BYTES = 64 * 1024;

/**
 * Run a command on the remote host. POSIX remotes execute it through the
 * login shell; Windows remotes run it as a PowerShell script. Output is
 * capped and flagged, a timeout returns what was collected, and exit 255
 * (an SSH transport failure, not the remote command) maps to the session's
 * error codes. Every call is appended to the project's audit log.
 */
export async function execRemote(
  session: SshSession,
  store: ArtifactStore,
  host: string,
  command: string,
  opts: ExecOptions = {},
): Promise<ExecResult> {
  session.checkHost(host);
  if (!session.execEnabled()) {
    throw new SshError('EXEC_DISABLED', 'ssh_exec is disabled (RE_SSH_UTIL_NO_EXEC=1)');
  }
  if (typeof command !== 'string' || command.trim().length === 0 || command.includes('\0')) {
    throw new SshError('INVALID_INPUT', 'command must be a non-empty string without NUL');
  }
  const timeoutS = clampInt(opts.timeoutS, DEFAULT_EXEC_TIMEOUT_S, 1, MAX_EXEC_TIMEOUT_S);
  const maxOutput = clampInt(opts.maxOutputBytes, DEFAULT_EXEC_OUTPUT_BYTES, 1024, MAX_EXEC_OUTPUT_BYTES);

  let cwd: string | undefined;
  if (opts.cwd !== undefined) {
    cwd = (await session.remotePath(host, opts.cwd)).display;
  }
  const os = await session.detectOs(host);
  const remoteCmd =
    os === 'windows'
      ? psCommand(
          [cwd ? `Set-Location -LiteralPath ${psLiteral(cwd)}` : '', command].filter(Boolean).join('\n'),
        )
      : cwd
        ? `cd ${shQuote(cwd)} && ${command}`
        : command;

  let stdoutBytes = 0;
  const onStdout = opts.onOutput
    ? (chunk: string) => {
        stdoutBytes += Buffer.byteLength(chunk);
        opts.onOutput!(chunk, stdoutBytes);
      }
    : undefined;

  const startedAt = Date.now();
  const res = await run(session.sshBin, [...session.baseArgs, host, remoteCmd], {
    timeoutMs: timeoutS * 1000,
    maxStdoutBytes: maxOutput,
    maxStderrBytes: Math.min(MAX_EXEC_STDERR_BYTES, maxOutput),
    onStdout,
  });
  const durationMs = Math.max(1, Date.now() - startedAt);

  if (res.code === 255 && !res.timedOut) {
    throw session.sshFailure(host, res, 'exec');
  }

  const result: ExecResult = {
    host,
    command,
    shell: os === 'windows' ? 'powershell' : 'sh',
    ...(cwd ? { cwd } : {}),
    exit_code: res.code,
    signal: res.signal,
    stdout: res.stdout,
    stderr: res.stderr,
    stdout_truncated: res.stdoutTruncated,
    stderr_truncated: res.stderrTruncated,
    timed_out: res.timedOut,
    duration_ms: durationMs,
  };
  await store.appendAudit({
    tool: 'ssh_exec',
    host,
    command,
    ...(cwd ? { cwd } : {}),
    exit_code: res.code,
    timed_out: res.timedOut,
    duration_ms: durationMs,
    stdout_bytes: stdoutBytes,
  });
  return result;
}
