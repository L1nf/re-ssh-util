import { spawn } from 'node:child_process';

export interface RunOptions {
  timeoutMs: number;
  input?: string;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  /** Decoded stdout chunk as it arrives; also fires once the stdout cap is reached. */
  onStdout?: (chunk: string) => void;
}

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
}

const DEFAULT_MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 2000;

export function run(command: string, args: string[], opts: RunOptions): Promise<RunResult> {
  const maxStdout = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderr = opts.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: `failed to spawn ${command}: ${String(err)}`,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let sigkillTimer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      resolve({ code, signal, stdout, stderr, stdoutTruncated, stderrTruncated, timedOut });
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      // ssh command output is text; Windows remotes emit CRLF. Normalize so
      // every parser downstream deals with \n only.
      const chunk = d.replace(/\r\n/g, '\n');
      opts.onStdout?.(chunk);
      if (stdout.length >= maxStdout) stdoutTruncated = true;
      else {
        if (stdout.length + chunk.length > maxStdout) stdoutTruncated = true;
        stdout = (stdout + chunk).slice(0, maxStdout);
      }
    });
    child.stderr.on('data', (d: string) => {
      if (stderr.length >= maxStderr) stderrTruncated = true;
      else {
        if (stderr.length + d.length > maxStderr) stderrTruncated = true;
        stderr = (stderr + d).slice(0, maxStderr);
      }
    });

    child.on('error', (err) => {
      stderr = (stderr + String(err)).slice(0, maxStderr);
      finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
    // EPIPE when the child exits before reading stdin (e.g. ssh fails before
    // the sftp batch is consumed). The close handler owns the result; an
    // unhandled stdin error would otherwise crash the process.
    child.stdin.on('error', () => {});

    killTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      sigkillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, KILL_GRACE_MS);
      sigkillTimer.unref?.();
    }, opts.timeoutMs);
    killTimer.unref?.();

    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}
