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
  entries: ListEntry[];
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
  cache_root: string;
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

export interface DepFetchEntry {
  name: string;
  status: 'fetched' | 'cache_hit' | 'not_found' | 'skipped' | 'error';
  /** 1 for direct dependencies, +1 per recursion level. */
  depth?: number;
  remote_path?: string;
  local_path?: string;
  sha256?: string;
  cache_hit?: boolean;
  /** Candidate remote paths probed (not_found/error). */
  tried?: string[];
  error?: string;
  /** Structured code when status === 'error'. */
  error_code?: SshErrorCode;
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
