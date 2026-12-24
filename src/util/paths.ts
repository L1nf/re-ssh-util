/**
 * Remote path classification and normalization. POSIX remotes use absolute
 * /paths; Windows OpenSSH accepts drive-letter paths where the shell prefers
 * C:/x and the SFTP subsystem requires /C:/x.
 */

export type RemotePathKind = 'posix' | 'windows';

export interface RemotePath {
  kind: RemotePathKind;
  /** Display/echo form: /abs for POSIX, C:/x for Windows. */
  display: string;
  /** Form to pass to the remote shell. */
  shell: string;
  /** Form to pass to sftp batch commands. */
  sftp: string;
}

const WIN_DRIVE = /^\/?([A-Za-z]):\/(.*)$/;

export function classifyRemotePath(input: string): RemotePathKind | null {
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
