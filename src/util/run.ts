import { spawn } from 'node:child_process';

export interface RunOptions {
  timeoutMs: number;
  input?: string;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
}

export interface RunResult {
  command: string;
  args: string[];
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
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
        command,
        args,
        code: null,
        signal: null,
        stdout: '',
        stderr: `failed to spawn ${command}: ${String(err)}`,
        timedOut: false,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let sigkillTimer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      resolve({ command, args, code, signal, stdout, stderr, timedOut });
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      // ssh command output is text; Windows remotes emit CRLF. Normalize so
      // every parser downstream deals with \n only.
      if (stdout.length < maxStdout) stdout = (stdout + d.replace(/\r\n/g, '\n')).slice(0, maxStdout);
    });
    child.stderr.on('data', (d: string) => {
      if (stderr.length < maxStderr) stderr = (stderr + d).slice(0, maxStderr);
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
