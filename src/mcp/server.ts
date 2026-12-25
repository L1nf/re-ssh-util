import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { SshClient } from '../ssh/client.js';
import type { SshClientOptions } from '../ssh/types.js';
import { SshError, excerpt } from '../util/errors.js';

const SERVER_NAME = 're-ssh-util';
// Mirrors package.json (the bundle avoids importing it just for this field).
const SERVER_VERSION = '0.2.1';

const HOST_DESC =
  'SSH host alias from ~/.ssh/config (optionally user@host). ProxyJump, SSH Agent and key auth come from the local OpenSSH configuration.';

const PROJECT_DIR = z
  .string()
  .min(1)
  .describe(
    'Absolute local project directory. Downloads go to <project_dir>/src/[/dest_dir]/, state and the audit log to <project_dir>/.re-ssh-util/. Required: the server has no default location. $HOME and / are rejected.',
  );

// Schemas shared by several tools; one definition keeps the wording in sync.
const MAX_BYTES = z.number().int().positive().optional().describe('Per-file size limit in bytes (default 512 MiB)');
const SEARCH_DEPTH = z.number().int().min(1).max(10).default(3).describe('Search depth (default 3)');
const SEARCH_TIMEOUT = z.number().int().min(1).max(300).default(30).describe('Search timeout in seconds (default 30)');
const DEP_EXTRA_DIRS = z
  .array(z.string().min(1))
  .max(16)
  .optional()
  .describe('Additional remote directories to probe for dependencies');
const DEP_SKIP = z
  .array(z.string().min(1))
  .max(64)
  .optional()
  .describe('Dependency names to skip (e.g. libc.so.6 when it is out of scope)');
const DEP_MAX_DEPTH = z
  .number()
  .int()
  .min(1)
  .max(3)
  .default(1)
  .describe('Recursion depth: 1 = direct dependencies only (default), up to 3 = transitive closure');

function progressSender(server: McpServer, extra: unknown, throttleMs = 250) {
  const progressToken = (extra as { _meta?: { progressToken?: string | number } })?._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  let lastSent = 0;
  return (progress: number, message?: string) => {
    const now = Date.now();
    if (now - lastSent < throttleMs) return;
    lastSent = now;
    server.server
      .notification({
        method: 'notifications/progress',
        params: {
          progressToken,
          progress,
          ...(message !== undefined ? { message } : {}),
        },
      })
      .catch(() => {});
  };
}

function ok(data: unknown) {
  const payload = typeof data === 'object' && data !== null ? { ok: true, ...data } : { ok: true, data };
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
}

function fail(err: unknown) {
  if (err instanceof SshError) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(err.toJSON(), null, 2) }], isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify({ ok: false, error: { code: 'INTERNAL', message } }, null, 2) },
    ],
    isError: true,
  };
}

function guard<T>(fn: () => Promise<T>) {
  // The SDK converts thrown tool errors into plain-text results; catch here so
  // every failure reaches the model as structured JSON.
  return fn().then(ok, fail);
}

export function buildServer(clientOpts?: SshClientOptions): McpServer {
  const client = new SshClient(clientOpts);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    'ssh_probe',
    {
      description:
        'Test SSH connectivity and SFTP availability for a host. Use this first to verify a target before any other operation.',
      inputSchema: { host: z.string().min(1).describe(HOST_DESC) },
    },
    async ({ host }) => guard(() => client.probe(host)),
  );

  server.registerTool(
    'ssh_stat',
    {
      description:
        'Check whether a remote file or directory exists and get its type, size (bytes), mtime (epoch seconds) and readability. Type/size/mtime describe the link TARGET (stat -L, dereferenced); when the path itself is a symlink the target field holds its destination, e.g. usrmerge /bin -> usr/bin.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        path: z.string().min(1).describe('Absolute remote path'),
      },
    },
    async ({ host, path: p }) => guard(() => client.stat(host, p)),
  );

  server.registerTool(
    'ssh_list',
    {
      description:
        'List one page of a remote directory (name, type, size, mtime). glob filters entry names, offset/limit select the page; total counts entries after the filter and next_offset is set when more remain.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        path: z.string().min(1).describe('Absolute remote directory path'),
        glob: z.string().min(1).optional().describe('Glob filter on entry names, e.g. "*.sys"'),
        offset: z.number().int().min(0).default(0).describe('Index of the first entry to return (default 0)'),
        limit: z.number().int().min(1).max(2000).default(200).describe('Page size (default 200)'),
      },
    },
    async ({ host, path: p, glob, offset, limit }) => guard(() => client.list(host, p, { glob, offset, limit })),
  );

  server.registerTool(
    'ssh_exec',
    {
      description:
        'Run a command on the remote host (login shell on POSIX, PowerShell on Windows; cwd sets the directory) and return exit_code, stdout, stderr and duration_ms. stdout is capped at max_output_bytes and flagged stdout_truncated; a timeout returns the output so far with timed_out=true. Emits progress notifications. Every call is appended to <project_dir>/.re-ssh-util/audit.jsonl.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        project_dir: PROJECT_DIR,
        command: z.string().min(1).describe('Command line for the remote shell (sh on POSIX, PowerShell on Windows)'),
        cwd: z.string().min(1).optional().describe('Absolute remote directory to run in'),
        timeout_s: z.number().int().min(1).max(600).default(60).describe('Timeout in seconds (default 60)'),
        max_output_bytes: z
          .number()
          .int()
          .min(1024)
          .max(2097152)
          .default(262144)
          .describe('stdout cap in bytes (default 262144); stderr is capped at 64 KiB'),
      },
    },
    async ({ host, project_dir, command, cwd, timeout_s, max_output_bytes }, extra) => {
      const send = progressSender(server, extra);
      return guard(() =>
        client.exec(host, project_dir, command, {
          cwd,
          timeoutS: timeout_s,
          maxOutputBytes: max_output_bytes,
          ...(send
            ? { onOutput: (chunk: string, bytes: number) => send(bytes, excerpt(chunk, 500)) }
            : {}),
        }),
      );
    },
  );

  server.registerTool(
    'ssh_push',
    {
      description:
        'Upload a local file to the remote host over SFTP: create the remote parent directory (mkdir), put the file, then verify the transfer by size or sha256 (verify). overwrite=false skips an existing remote file. remote_path may be absolute, relative to remote_dir, or omitted (= remote_dir/<local base name>); remote_dir defaults to ~/workdir-<project basename> on the remote. A remote_path ending in "/" names a directory and the local base name is appended.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        project_dir: PROJECT_DIR,
        local_path: z.string().min(1).describe('Absolute local file path'),
        remote_path: z.string().min(1).optional().describe('Remote file path: absolute, ~/..., or relative to remote_dir'),
        remote_dir: z
          .string()
          .min(1)
          .optional()
          .describe('Remote directory for a relative or omitted remote_path (absolute or ~/...; default ~/workdir-<project basename>)'),
        overwrite: z.boolean().default(true).describe('Replace an existing remote file (default true)'),
        mkdir: z.boolean().default(true).describe('Create the remote parent directory (default true)'),
        verify: z.enum(['size', 'sha256', 'none']).default('size').describe('Post-upload check (default size)'),
      },
    },
    async ({ host, project_dir, local_path, remote_path, remote_dir, overwrite, mkdir, verify }) =>
      guard(() =>
        client.push(host, project_dir, local_path, remote_path, { overwrite, mkdir, verify, remoteDir: remote_dir }),
      ),
  );

  server.registerTool(
    'ssh_push_dir',
    {
      description:
        'Upload a local directory\'s files to a remote directory under a file-count and total-byte budget (smallest first; over-budget files are skipped). remote_dir defaults to ~/workdir-<project basename>. Parent directories are created, files go in one SFTP batch and every target is stat-ed afterwards: uploaded / size_mismatch / failed.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        project_dir: PROJECT_DIR,
        local_dir: z.string().min(1).describe('Absolute local directory path'),
        remote_dir: z
          .string()
          .min(1)
          .optional()
          .describe('Remote target directory (absolute or ~/...; default ~/workdir-<project basename>)'),
        pattern: z.string().min(1).optional().describe('Glob filter on file names, e.g. "*.c"'),
        max_depth: z.number().int().min(1).max(10).default(3).describe('Directory depth (default 3)'),
        max_files: z.number().int().min(1).max(500).default(50).describe('File-count budget (default 50)'),
        max_total_bytes: z
          .number()
          .int()
          .positive()
          .default(268435456)
          .describe('Total-byte budget (default 268435456 = 256 MiB)'),
        overwrite: z.boolean().default(true).describe('Replace existing remote files (default true)'),
      },
    },
    async ({ host, project_dir, local_dir, remote_dir, pattern, max_depth, max_files, max_total_bytes, overwrite }) =>
      guard(() =>
        client.pushDir(host, project_dir, local_dir, remote_dir, {
          pattern,
          maxDepth: max_depth,
          maxFiles: max_files,
          maxTotalBytes: max_total_bytes,
          overwrite,
        }),
      ),
  );

  server.registerTool(
    'ssh_hash',
    {
      description:
        'Checksum up to 100 remote files in one round-trip and return hash + size per file (sha256 by default). Use it to compare remote files against local copies without downloading them. timeout_s (default 120) bounds the round-trip; raise it for multi-gigabyte files.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        paths: z.array(z.string().min(1)).min(1).max(100).describe('Absolute remote file paths'),
        algorithm: z.enum(['sha256', 'sha1', 'sha512', 'md5']).default('sha256').describe('Hash algorithm (default sha256)'),
        timeout_s: z.number().int().min(1).max(600).default(120).describe('Timeout per 100-path chunk in seconds (default 120)'),
      },
    },
    async ({ host, paths, algorithm, timeout_s }) => guard(() => client.hash(host, paths, algorithm, timeout_s)),
  );

  server.registerTool(
    'ssh_find',
    {
      description:
        'Bounded search for files under a remote directory. Supports a glob pattern and enforces max depth, result count and timeout; truncated=true means more matches existed.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        path: z.string().min(1).describe('Absolute remote directory to search under'),
        pattern: z
          .string()
          .optional()
          .describe('Optional glob for find -name, e.g. "*.so" or "libcrypto*"'),
        max_depth: SEARCH_DEPTH,
        max_results: z.number().int().min(1).max(1000).default(50).describe('Result cap (default 50)'),
        timeout_s: SEARCH_TIMEOUT,
      },
    },
    async ({ host, path: p, pattern, max_depth, max_results, timeout_s }) =>
      guard(() =>
        client.find(host, p, {
          pattern,
          maxDepth: max_depth,
          maxResults: max_results,
          timeoutS: timeout_s,
        }),
      ),
  );

  server.registerTool(
    'ssh_grep',
    {
      description:
        'Bounded remote content search: list files under a directory whose content matches a pattern. Binary files are searched as text (grep -a), so symbols and string literals inside .so/executables are found without downloading them. Literal matching by default, POSIX extended regex opt-in.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        path: z.string().min(1).describe('Absolute remote directory to search under'),
        pattern: z.string().min(1).describe('Search pattern (content to find inside files)'),
        regex: z.boolean().default(false).describe('Treat pattern as POSIX extended regex (default literal)'),
        max_depth: SEARCH_DEPTH,
        max_results: z.number().int().min(1).max(200).default(50).describe('Result cap (default 50)'),
        timeout_s: SEARCH_TIMEOUT,
      },
    },
    async ({ host, path: p, pattern, regex, max_depth, max_results, timeout_s }) =>
      guard(() =>
        client.grep(host, p, pattern, {
          regex,
          maxDepth: max_depth,
          maxResults: max_results,
          timeoutS: timeout_s,
        }),
      ),
  );

  server.registerTool(
    'ssh_fetch_deps',
    {
      description:
        'Resolve the shared-library dependencies of an already-downloaded local ELF (DT_NEEDED + rpath/$ORIGIN), PE (import table) or Mach-O (LC_LOAD_DYLIB) binary and fetch every dependency present on the remote host. Loader directories come from the binary (Linux arch dirs, Windows System32/SysWOW64 by bitness, macOS loader dirs); candidates are probed with batched stats and reported per library. Use before hunting for libraries manually.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        project_dir: PROJECT_DIR,
        local_path: z
          .string()
          .min(1)
          .describe('Absolute local path of the cached binary (local_path from ssh_fetch)'),
        extra_dirs: DEP_EXTRA_DIRS,
        skip: DEP_SKIP,
        max_depth: DEP_MAX_DEPTH,
        max_bytes: MAX_BYTES,
      },
    },
    async ({ host, project_dir, local_path, extra_dirs, skip, max_depth, max_bytes }) =>
      guard(() =>
        client.fetchDeps(host, project_dir, local_path, {
          extraDirs: extra_dirs,
          skip,
          maxDepth: max_depth,
          maxBytes: max_bytes,
        }),
      ),
  );

  server.registerTool(
    'ssh_fetch_dir',
    {
      description:
        'Batch-fetch the files of a remote directory under a file-count cap and a total-byte budget (smallest files first). Use for plugin directories, /lib/modules/<kernel> and similar sets; individual over-budget files are reported as skipped.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        project_dir: PROJECT_DIR,
        path: z.string().min(1).describe('Absolute remote directory to fetch from'),
        pattern: z.string().min(1).optional().describe('Optional glob for find -name, e.g. "*.so*"'),
        max_depth: z.number().int().min(1).max(10).default(1).describe('Directory depth (default 1)'),
        max_files: z.number().int().min(1).max(200).default(20).describe('File-count budget (default 20)'),
        max_total_bytes: z
          .number()
          .int()
          .positive()
          .default(268435456)
          .describe('Total-byte budget (default 268435456 = 256 MiB)'),
        timeout_s: z.number().int().min(1).max(300).default(60).describe('Discovery timeout in seconds (default 60)'),
        max_bytes: MAX_BYTES,
      },
    },
    async ({ host, project_dir, path: p, pattern, max_depth, max_files, max_total_bytes, timeout_s, max_bytes }) =>
      guard(() =>
        client.fetchDir(host, project_dir, p, {
          pattern,
          maxDepth: max_depth,
          maxFiles: max_files,
          maxTotalBytes: max_total_bytes,
          timeoutS: timeout_s,
          maxBytes: max_bytes,
        }),
      ),
  );

  server.registerTool(
    'ssh_resolve_symbol',
    {
      description:
        'Resolve symbol names imported by a downloaded local ELF, PE or Mach-O binary against its dependencies: dependencies are fetched as needed (cache-aware) and their exports (.dynsym, PE export table, Mach-O symtab) are parsed locally. Returns the owning library, its local path and the export address (ELF/Mach-O VA or PE RVA).',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        project_dir: PROJECT_DIR,
        local_path: z
          .string()
          .min(1)
          .describe('Absolute local path of the cached binary (local_path from ssh_fetch)'),
        symbols: z
          .array(z.string().min(1))
          .min(1)
          .max(32)
          .describe('Symbol names to resolve, e.g. ["printf", "EVP_DigestSignInit"]'),
        skip: DEP_SKIP,
        extra_dirs: DEP_EXTRA_DIRS,
        max_depth: DEP_MAX_DEPTH,
        max_bytes: MAX_BYTES,
      },
    },
    async ({ host, project_dir, local_path, symbols, skip, extra_dirs, max_depth, max_bytes }) =>
      guard(() =>
        client.resolveSymbol(host, project_dir, local_path, symbols, {
          skip,
          extraDirs: extra_dirs,
          maxDepth: max_depth,
          maxBytes: max_bytes,
        }),
      ),
  );

  server.registerTool(
    'ssh_fetch',
    {
      description:
        'Download a remote file over SFTP (resumable, SHA-256 verified) into <project_dir>/src/ or src/<dest_dir>/ and return the local path with provenance and transfer stats. gzip/xz/zstd/bzip2 files are auto-decompressed (original kept in cache). Re-fetching an unchanged file returns cache_hit=true. Emits progress notifications.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        project_dir: PROJECT_DIR,
        path: z
          .string()
          .min(1)
          .optional()
          .describe('Exact absolute remote file path'),
        candidates: z
          .array(z.string().min(1))
          .min(1)
          .max(16)
          .optional()
          .describe(
            'Ordered candidate absolute paths probed in one batched stat; the first existing file is fetched. ' +
              'Typical sources: loader dirs (/lib, /lib64, /usr/lib, /usr/lib/<multiarch>, /usr/local/lib), ' +
              'the analyzed binary\'s own directory, known rpath/$ORIGIN.',
          ),
        max_bytes: MAX_BYTES,
        dest_dir: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Subdirectory under <project_dir>/src/ to place the file in (created if missing), e.g. "targets" or "pocvm3/C/Windows/System32". Absolute paths and ".." are rejected; the file keeps its remote base name.',
          ),
      },
    },
    async ({ host, project_dir, path, candidates, max_bytes, dest_dir }, extra) => {
      if (!path && !candidates) {
        return fail(
          new SshError('INVALID_INPUT', 'Provide either path (exact) or candidates (ordered list)'),
        );
      }
      const paths = [...(path ? [path] : []), ...(candidates ?? [])];
      const send = progressSender(server, extra, 0);
      const onProgress = send ? (bytes: number, _total: number | null) => send(bytes) : undefined;
      return guard(() =>
        client.fetch(host, project_dir, paths, { maxBytes: max_bytes, onProgress, destDir: dest_dir }),
      );
    },
  );

  return server;
}

/** Connect to stdio; a startup failure is logged and exits the process with 1. */
export async function main(): Promise<void> {
  try {
    const server = buildServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error(`[${SERVER_NAME}] ready`);
  } catch (err) {
    console.error(`[${SERVER_NAME}] fatal:`, err);
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isDirectRun) void main();
