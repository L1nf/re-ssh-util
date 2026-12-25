export type SshErrorCode =
  | 'INVALID_INPUT'
  | 'HOST_NOT_ALLOWED'
  | 'HOST_UNREACHABLE'
  | 'AUTH_FAILED'
  | 'HOST_KEY_REJECTED'
  | 'TIMEOUT'
  | 'REMOTE_NOT_FOUND'
  | 'REMOTE_ERROR'
  | 'PERMISSION_DENIED'
  | 'TOO_LARGE'
  | 'SFTP_ERROR'
  | 'EXEC_DISABLED'
  | 'PUSH_DISABLED'
  | 'LOCAL_NOT_FOUND'
  | 'VERIFY_FAILED';

export class SshError extends Error {
  constructor(
    readonly code: SshErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SshError';
  }

  toJSON(): Record<string, unknown> {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

// Host aliases from ~/.ssh/config, optionally with an explicit user@ prefix.
const HOST_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertHost(host: string): void {
  if (typeof host !== 'string' || !HOST_RE.test(host)) {
    throw new SshError('INVALID_INPUT', `Invalid SSH host alias: ${JSON.stringify(host)}`, {
      hint: 'Use a host alias from ~/.ssh/config, optionally user@host',
    });
  }
}

/** Local paths must be absolute; remote paths are validated by SshSession.remotePath. */
export function assertLocalPath(p: string, label = 'local_path'): void {
  if (typeof p !== 'string' || !p.startsWith('/')) {
    throw new SshError('INVALID_INPUT', `${label} must be absolute: ${JSON.stringify(p)}`);
  }
}

export function excerpt(text: string, maxLen = 400): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + '…';
}
