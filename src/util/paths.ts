import { SshError } from './errors.js';

/**
 * Remote path classification and normalization. POSIX remotes use absolute
 * /paths; Windows OpenSSH accepts drive-letter paths where the shell prefers
 * C:/x and the SFTP subsystem requires /C:/x.
 */

export interface RemotePath {
  kind: 'posix' | 'windows';
  /** Display/echo form: /abs for POSIX, C:/x for Windows. */
  display: string;
  /** Form to pass to the remote shell. */
  shell: string;
  /** Form to pass to sftp batch commands. */
  sftp: string;
}

const WIN_DRIVE = /^\/?([A-Za-z]):\/(.*)$/;

function classifyRemotePath(input: string): 'posix' | 'windows' | null {
  if (typeof input !== 'string' || input.length === 0 || /[\0\n\r]/.test(input)) return null;
  const p = input.replace(/\\/g, '/');
  if (p.startsWith('/')) {
    // /C:/... is a Windows path in SFTP form; /abs stays POSIX.
    return WIN_DRIVE.test(p) ? 'windows' : 'posix';
  }
  if (WIN_DRIVE.test(p)) return 'windows';
  return null;
}

export function normalizeRemotePath(input: string): RemotePath | null {
  const kind = classifyRemotePath(input);
  if (kind === null) return null;
  const p = input.replace(/\\/g, '/');
  if (kind === 'posix') {
    return { kind, display: p, shell: p, sftp: p };
  }
  const m = p.match(WIN_DRIVE)!;
  const drive = m[1].toUpperCase();
  const rest = m[2];
  const driveForm = `${drive}:/${rest}`;
  return {
    kind,
    display: driveForm,
    shell: driveForm,
    sftp: `/${driveForm}`,
  };
}

/**
 * Validate a `dest_dir` tool argument: a relative subdirectory under
 * <project_dir>/src/. Backslashes fold to "/", "." segments drop, and absolute
 * paths or ".." are rejected so nothing can land outside src/.
 */
export function normalizeDestDir(input?: string): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'string') {
    throw new SshError('INVALID_INPUT', `dest_dir must be a string: ${JSON.stringify(input)}`);
  }
  const raw = input.trim();
  if (/[\0\n\r]/.test(raw)) {
    throw new SshError('INVALID_INPUT', 'dest_dir must not contain control characters');
  }
  const unified = raw.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:\//.test(unified)) {
    throw new SshError(
      'INVALID_INPUT',
      `dest_dir must be a relative subdirectory under src/, got ${JSON.stringify(input)}`,
    );
  }
  const parts = unified.split('/').filter((s) => s.length > 0 && s !== '.');
  if (parts.some((s) => s === '..')) {
    throw new SshError('INVALID_INPUT', `dest_dir must not contain "..": ${JSON.stringify(input)}`);
  }
  return parts.length > 0 ? parts.join('/') : undefined;
}

/** Shell-style glob ("*" and "?" never cross "/") to an anchored RegExp. */
export function globToRegExp(glob: string, flags = ''): RegExp {
  let source = '';
  for (const ch of glob) {
    if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
  }
  return new RegExp(`^${source}$`, flags);
}
