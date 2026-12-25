import type { BinaryFormat } from '../binary/binary.js';
import type { SshErrorCode } from '../util/errors.js';

export interface SshClientOptions {
  sshBin?: string;
  sftpBin?: string;
  connectTimeoutS?: number;
  fetchTimeoutMs?: number;
  defaultMaxBytes?: number;
}

export interface ProbeResult {
  host: string;
  ssh_ok: boolean;
  sftp_ok: boolean;
  error?: { code: string; message: string };
}

export type FileType = 'file' | 'directory' | 'symlink' | 'other' | null;

export interface StatResult {
  host: string;
  path: string;
  exists: boolean;
  type: FileType;
  size: number | null;
  mtime: number | null;
  readable: boolean | null;
  /** Symlink target (only set when type is symlink). */
  target?: string;
}

export interface ListEntry {
  name: string;
  type: Exclude<FileType, null>;
  size: number | null;
  mtime: number | null;
}

export interface ListResult {
  host: string;
  path: string;
  /** Entries after the glob filter, before paging. */
  total: number;
  offset: number;
  entries: ListEntry[];
  truncated: boolean;
  /** Offset of the next page; present only when truncated. */
  next_offset?: number;
}

export interface ListOptions {
  /** Glob applied to entry names, e.g. "*.sys". */
  glob?: string;
  offset?: number;
  limit?: number;
}

export interface FindOptions {
  pattern?: string;
  maxDepth?: number;
  maxResults?: number;
  timeoutS?: number;
}

export interface FindResult {
  host: string;
  path: string;
  pattern?: string;
  matches: string[];
  count: number;
  truncated: boolean;
}

export interface GrepOptions {
  regex?: boolean;
  maxDepth?: number;
  maxResults?: number;
  timeoutS?: number;
}

export interface GrepResult {
  host: string;
  path: string;
  pattern: string;
  mode: 'literal' | 'regex';
  matches: string[];
  count: number;
  truncated: boolean;
}

export interface FetchResult {
  target: string;
  remote_path: string;
  local_path: string;
  sha256: string;
  size: number;
  cache_hit: boolean;
  remote_mtime: number | null;
  fetched_at: string;
  /** Project directory the artifact was placed in (the project_dir argument). */
  project_dir: string;
  /** Subdirectory under src/ the artifact was placed in (ssh_fetch dest_dir). */
  dest_dir?: string;
  resolved_via: 'path' | 'candidates';
  tried?: string[];
  /** Fresh downloads only: wall time, average speed, and whether a partial was resumed. */
  duration_ms?: number;
  bytes_per_sec?: number;
  resumed?: boolean;
  /** Set when the download was auto-decompressed; local_path/sha256/size then describe the decompressed copy. */
  decompressed?: boolean;
  decompress_format?: string;
  compressed_local_path?: string;
  compressed_sha256?: string;
  compressed_size?: number;
  /** Decompression was attempted but failed; the compressed artifact is returned instead. */
  decompress_error?: string;
}

export type ProgressFn = (bytes: number, total: number | null) => void;

export interface FetchOptions {
  maxBytes?: number;
  /** Subdirectory under <project_dir>/src/ (relative, no ".."). */
  destDir?: string;
  onProgress?: ProgressFn;
}

export interface DepFetchEntry {
  name: string;
  status: 'fetched' | 'cache_hit' | 'not_found' | 'skipped' | 'error';
  /** 1 for direct dependencies, +1 per recursion level. */
  depth?: number;
  remote_path?: string;
  local_path?: string;
  sha256?: string;
  /** Candidate remote paths probed (not_found/error). */
  tried?: string[];
  error?: string;
  /** Structured code when status === 'error'. */
  error_code?: SshErrorCode;
}

/** Options shared by the dependency-closure walkers (fetchDeps, resolveSymbol). */
export interface DepsOptions {
  extraDirs?: string[];
  skip?: string[];
  maxBytes?: number;
  maxDepth?: number;
}

export interface DepsResult {
  host: string;
  binary: string;
  /** Container format of the parsed binary. */
  format: BinaryFormat;
  arch: string;
  origin_dir: string | null;
  searched_dirs: string[];
  /** Recursion depth actually used (1 = direct dependencies only). */
  max_depth: number;
  needed: DepFetchEntry[];
  counts: Record<string, number>;
  /** True when the total-library cap stopped the walk. */
  truncated: boolean;
}

export interface DirFetchEntry {
  remote_path: string;
  status: 'fetched' | 'cache_hit' | 'skipped';
  local_path?: string;
  sha256?: string;
  size: number | null;
}

export interface DirFetchOptions {
  pattern?: string;
  maxDepth?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  timeoutS?: number;
  maxBytes?: number;
}

export interface DirFetchResult {
  host: string;
  path: string;
  pattern?: string;
  files: DirFetchEntry[];
  counts: Record<string, number>;
  total_bytes: number;
  truncated: boolean;
}

export interface SymbolResolution {
  name: string;
  /** True when the binary's .dynsym imports this symbol (ST_SHN_UNDEF). */
  imported: boolean;
  resolved: boolean;
  library?: string;
  library_local_path?: string;
  library_sha256?: string;
  /** Export virtual address in the dependency, 0x-hex. */
  address?: string;
  /** Address space of `address`: link-time VA (ELF) or RVA (PE). */
  address_kind?: 'va' | 'rva';
  /** Symbol version when the export is versioned (e.g. GLIBC_2.2.5). */
  version?: string;
  size?: number;
  kind?: 'func' | 'object' | 'other';
}

export interface ResolveResult {
  host: string;
  binary: string;
  format: BinaryFormat;
  symbols: SymbolResolution[];
  searched: DepFetchEntry[];
  counts: Record<string, number>;
}

export interface ExecOptions {
  cwd?: string;
  timeoutS?: number;
  maxOutputBytes?: number;
  /** Decoded stdout chunk plus the cumulative byte count. */
  onOutput?: (chunk: string, bytes: number) => void;
}

export interface ExecResult {
  host: string;
  command: string;
  shell: 'sh' | 'powershell';
  cwd?: string;
  exit_code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  timed_out: boolean;
  duration_ms: number;
}

export type HashAlgorithm = 'sha256' | 'sha1' | 'sha512' | 'md5';

export interface HashEntry {
  path: string;
  status: 'hashed' | 'not_found' | 'error';
  hash: string | null;
  size: number | null;
}

export interface HashResult {
  host: string;
  algorithm: HashAlgorithm;
  files: HashEntry[];
  counts: Record<string, number>;
}

export type PushVerify = 'size' | 'sha256' | 'none';

export interface PushOptions {
  overwrite?: boolean;
  mkdir?: boolean;
  verify?: PushVerify;
  /** Remote directory for a relative or omitted remote_path; "~/..." is expanded on the remote. */
  remoteDir?: string;
}

export interface PushResult {
  host: string;
  local_path: string;
  remote_path: string;
  size: number;
  sha256?: string;
  status: 'uploaded' | 'skipped_exists';
  verify: PushVerify;
  remote_size: number | null;
  duration_ms: number;
  bytes_per_sec: number;
}

export interface PushDirOptions {
  pattern?: string;
  maxDepth?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  overwrite?: boolean;
}

export interface PushDirEntry {
  local_path: string;
  remote_path: string;
  status: 'uploaded' | 'size_mismatch' | 'failed' | 'skipped' | 'skipped_exists';
  size: number;
  remote_size?: number | null;
}

export interface PushDirResult {
  host: string;
  local_dir: string;
  remote_dir: string;
  pattern?: string;
  files: PushDirEntry[];
  counts: Record<string, number>;
  total_bytes: number;
  duration_ms: number;
}
