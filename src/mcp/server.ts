import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { ArtifactStore, defaultDataRoot } from '../cache/store.js';
import { SshClient, SshClientOptions } from '../ssh/client.js';
import { SshError } from '../util/errors.js';

const SERVER_NAME = 're-ssh-util';
// Mirrors package.json (the bundle avoids importing it just for this field).
const SERVER_VERSION = '0.1.0';

const HOST_DESC =
  'SSH host alias from ~/.ssh/config (optionally user@host). ProxyJump, SSH Agent and key auth come from the local OpenSSH configuration.';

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

function buildServer(storeOpts?: { root?: string }, clientOpts?: SshClientOptions): McpServer {
  const store = new ArtifactStore(storeOpts?.root ?? defaultDataRoot());
  const client = new SshClient(store, clientOpts);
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
      description: 'List the entries of a remote directory (name, type, size, mtime).',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        path: z.string().min(1).describe('Absolute remote directory path'),
      },
    },
    async ({ host, path: p }) => guard(() => client.list(host, p)),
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
        max_depth: z.number().int().min(1).max(10).default(3).describe('Search depth (default 3)'),
        max_results: z.number().int().min(1).max(1000).default(50).describe('Result cap (default 50)'),
        timeout_s: z.number().int().min(1).max(300).default(30).describe('Search timeout in seconds (default 30)'),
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
        max_depth: z.number().int().min(1).max(10).default(3).describe('Search depth (default 3)'),
        max_results: z.number().int().min(1).max(200).default(50).describe('Result cap (default 50)'),
        timeout_s: z.number().int().min(1).max(300).default(30).describe('Search timeout in seconds (default 30)'),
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
        'Resolve the shared-library dependencies of an already-downloaded local ELF (DT_NEEDED + rpath/$ORIGIN), PE (import table) or Mach-O (LC_LOAD_DYLIB install names) binary and fetch every dependency that exists on the remote host. Derives loader directories from the binary (Linux arch dirs; Windows System32/SysWOW64 by bitness; macOS loader dirs), probes candidates with batched stat calls and reports per-library results. Use this before manually hunting for dependency libraries.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        local_path: z
          .string()
          .min(1)
          .describe('Absolute local path of the cached binary (local_path from ssh_fetch)'),
        extra_dirs: z
          .array(z.string().min(1))
          .max(16)
          .optional()
          .describe('Additional remote directories to probe for dependencies'),
        skip: z
          .array(z.string().min(1))
          .max(64)
          .optional()
          .describe('Library names to skip (e.g. libc.so.6 when it is out of scope)'),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(3)
          .default(1)
          .describe('Recursion depth: 1 = direct dependencies only (default), up to 3 = transitive closure'),
        max_bytes: z.number().int().positive().optional().describe('Per-file size limit in bytes (default 512 MiB)'),
      },
    },
    async ({ host, local_path, extra_dirs, skip, max_depth, max_bytes }) =>
      guard(() =>
        client.fetchDeps(host, local_path, {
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
        max_bytes: z.number().int().positive().optional().describe('Per-file size limit in bytes (default 512 MiB)'),
      },
    },
    async ({ host, path: p, pattern, max_depth, max_files, max_total_bytes, timeout_s, max_bytes }) =>
      guard(() =>
        client.fetchDir(host, p, {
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
        'Resolve symbol names imported by an already-downloaded local ELF, PE or Mach-O binary against its dependencies: dependencies are fetched as needed (loader-dir candidates, cache-aware) and their exports (.dynsym, PE export table or Mach-O symtab) are parsed locally. Returns the owning library, its local cache path and the export address (ELF/Mach-O VA or PE RVA) — use before manually hunting through libraries.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
        local_path: z
          .string()
          .min(1)
          .describe('Absolute local path of the cached binary (local_path from ssh_fetch)'),
        symbols: z
          .array(z.string().min(1))
          .min(1)
          .max(32)
          .describe('Symbol names to resolve, e.g. ["printf", "EVP_DigestSignInit"]'),
        skip: z
          .array(z.string().min(1))
          .max(64)
          .optional()
          .describe('Dependency names to skip (e.g. libc.so.6 when out of scope)'),
        extra_dirs: z
          .array(z.string().min(1))
          .max(16)
          .optional()
          .describe('Additional remote directories to probe for dependencies'),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(3)
          .default(1)
          .describe('Dependency closure depth: 1 = direct dependencies only (default), up to 3 = transitive'),
        max_bytes: z.number().int().positive().optional().describe('Per-file size limit in bytes (default 512 MiB)'),
      },
    },
    async ({ host, local_path, symbols, skip, extra_dirs, max_depth, max_bytes }) =>
      guard(() =>
        client.resolveSymbol(host, local_path, symbols, {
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
        'Download a remote file over SFTP (resumable), verify it with SHA-256, place it under the workspace src/ directory and return the absolute local path plus provenance and transfer stats. gzip/xz/zstd/bzip2 downloads are auto-decompressed (original kept in cache; local_path then points at the decompressed copy). Pass candidates proactively when the exact location is uncertain: all candidates are probed in one batched stat call per path kind and the first existing file in list order wins. Re-fetching an unchanged file returns cache_hit=true. Supports progress notifications.',
      inputSchema: {
        host: z.string().min(1).describe(HOST_DESC),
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
            'Ordered candidate absolute paths probed via ssh_stat; the first existing file is fetched. ' +
              'Typical sources: loader dirs (/lib, /lib64, /usr/lib, /usr/lib/<multiarch>, /usr/local/lib), ' +
              'the analyzed binary\'s own directory, known rpath/$ORIGIN.',
          ),
        max_bytes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Size limit in bytes (default 536870912 = 512 MiB)`),
      },
    },
    async ({ host, path, candidates, max_bytes }, extra) => {
      if (!path && !candidates) {
        return fail(
          new SshError('INVALID_INPUT', 'Provide either path (exact) or candidates (ordered list)'),
        );
      }
      const paths = [...(path ? [path] : []), ...(candidates ?? [])];
      // Live transfer progress for clients that pass a progressToken.
      const progressToken = (extra as { _meta?: { progressToken?: string | number } })?._meta?.progressToken;
      const onProgress =
        progressToken === undefined
          ? undefined
          : (bytes: number, total: number | null) => {
              server.server
                .notification({
                  method: 'notifications/progress',
                  params: {
                    progressToken,
                    progress: bytes,
                    ...(total !== null ? { total } : {}),
                  },
                })
                .catch(() => {});
            };
      return guard(() => client.fetch(host, paths, max_bytes, onProgress));
    },
  );

  return server;
}

export async function main(): Promise<void> {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${SERVER_NAME}] ready, cache root: ${defaultDataRoot()}`);
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`[${SERVER_NAME}] fatal:`, err);
    process.exit(1);
  });
}
