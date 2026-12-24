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
  | 'SFTP_ERROR';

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

export function assertRemotePath(p: string): void {
  if (typeof p !== 'string' || !/^(\/|[A-Za-z]:[\\/])/.test(p.replace(/\\/g, '/'))) {
    throw new SshError(
      'INVALID_INPUT',
      `Remote path must be absolute (POSIX /path, Windows C:/x or /C:/x): ${JSON.stringify(p)}`,
    );
  }
  if (/[\0\n\r]/.test(p)) {
    throw new SshError('INVALID_INPUT', 'Remote path must not contain control characters');
  }
}

export function excerpt(text: string, maxLen = 400): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + '…';
}
