import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SshError } from '../util/errors.js';

/**
 * Workspace layout inside the project directory (the required project_dir
 * argument of every tool with local side effects):
 *
 *   src/    downloaded originals + decompressed copies; ssh_fetch dest_dir
 *           selects a subdirectory under src/
 *   .re-ssh-util/      internal state: index, per-artifact metadata, partial
 *                      downloads, scratch, audit.jsonl
 *
 * Originals are placed at src/<name>; the same content from another origin
 * dedupes onto the same file, and a different file with a colliding name
 * lands at src/<name>.<sha8>.
 */

export interface IndexEntry {
  src_path: string;
  sha256: string;
  size: number;
  mtime: number;
  fetched_at: string;
}

interface IndexFile {
  version: 2;
  entries: Record<string, Record<string, IndexEntry>>;
  by_sha: Record<string, string[]>;
  /** src/<name> -> sha256; derived from by_sha, never persisted. */
  by_path: Record<string, string>;
}

export interface ArtifactMetadata {
  sha256: string;
  src_path: string;
  size: number;
  mtime: number;
  fetched_at: string;
  target: string;
  remote_path: string;
  file_name: string;
  /** Set on a compressed artifact: where its decompressed copy lives. */
  decompressed?: { sha256: string; file_name: string };
  /** Set on a decompressed artifact: which compressed artifact produced it. */
  derived_from?: { sha256: string; file_name: string };
}

/** Provenance of one imported file; the index entry is derived from it. */
interface ImportMeta {
  sha256: string;
  target: string;
  remote_path: string;
  size: number;
  mtime: number;
  fileName: string;
}

const INTERNAL_DIR = '.re-ssh-util';

/**
 * Validate the project_dir tool argument: absolute, existing directory, and
 * neither the home directory nor a filesystem root. The server has no default
 * for it on purpose, so nothing is ever written to a location the caller did
 * not name.
 */
export async function resolveProjectDir(input: string): Promise<string> {
  const invalid = (message: string) => new SshError('INVALID_INPUT', message);
  if (typeof input !== 'string' || input.length === 0 || /[\0\n\r]/.test(input)) {
    throw invalid(`project_dir must be a non-empty string: ${JSON.stringify(input)}`);
  }
  if (!path.isAbsolute(input)) {
    throw invalid(`project_dir must be an absolute path: ${JSON.stringify(input)}`);
  }
  const dir = path.resolve(input);
  if (dir === path.resolve(os.homedir()) || dir === path.parse(dir).root) {
    throw invalid(`project_dir must be a project directory, not ${dir}`);
  }
  const stat = await fs.stat(dir).catch(() => null);
  if (!stat) throw invalid(`project_dir does not exist: ${dir}`);
  if (!stat.isDirectory()) {
    throw invalid(`project_dir must be a directory: ${dir}`);
  }
  return dir;
}

export class ArtifactStore {
  readonly srcDir: string;
  readonly internals: string;
  readonly auditPath: string;
  private readonly metaDir: string;
  private readonly tmpDir: string;
  private readonly indexPath: string;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private metaQueue: Promise<unknown> = Promise.resolve();
  private importQueue: Promise<unknown> = Promise.resolve();
  private auditQueue: Promise<unknown> = Promise.resolve();
  /** Parsed index keyed by (mtime, size); invalidated on every write. */
  private indexCache: { mtimeMs: number; size: number; idx: IndexFile } | null = null;
  /** Memoized so repeated imports do not re-run mkdir + tmp sweeping. */
  private initPromise: Promise<void> | null = null;

  constructor(readonly root: string) {
    this.srcDir = path.join(this.root, 'src');
    this.internals = path.join(this.root, INTERNAL_DIR);
    this.auditPath = path.join(this.internals, 'audit.jsonl');
    this.metaDir = path.join(this.internals, 'meta');
    this.tmpDir = path.join(this.internals, 'tmp');
    this.indexPath = path.join(this.internals, 'index.json');
  }

  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await fs.mkdir(this.srcDir, { recursive: true });
        await fs.mkdir(this.metaDir, { recursive: true });
        await fs.mkdir(this.tmpDir, { recursive: true });
        await this.sweepStaleTmp().catch(() => {});
      })().catch((err: unknown) => {
        // Retry on the next call instead of caching a transient failure.
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  /**
   * Append one audit record. Audit is best-effort: a write failure never
   * fails the operation that is being recorded.
   */
  appendAudit(entry: Record<string, unknown>): Promise<void> {
    const task = this.auditQueue.then(async () => {
      await this.init();
      await fs.appendFile(this.auditPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
    });
    this.auditQueue = task.catch(() => {});
    return task.catch(() => {});
  }

  private async sweepStaleTmp(maxAgeMs = 24 * 3600 * 1000): Promise<void> {
    const entries = await fs.readdir(this.tmpDir, { withFileTypes: true }).catch(() => []);
    const now = Date.now();
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(this.tmpDir, e.name);
      const st = await fs.stat(dir).catch(() => null);
      if (st && now - st.mtimeMs > maxAgeMs) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private emptyIndex(): IndexFile {
    return { version: 2, entries: {}, by_sha: {}, by_path: {} };
  }

  private async readIndex(opts: { fresh?: boolean } = {}): Promise<IndexFile> {
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(this.indexPath);
    } catch {
      this.indexCache = null;
      return this.emptyIndex();
    }
    if (!opts.fresh && this.indexCache) {
      const cache = this.indexCache;
      if (cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.idx;
    }
    let raw: string;
    try {
      raw = await fs.readFile(this.indexPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.indexCache = null;
        return this.emptyIndex();
      }
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as IndexFile;
      if (parsed && parsed.version === 2 && parsed.entries && parsed.by_sha) {
        parsed.by_path = byPathFrom(parsed.by_sha);
        if (!opts.fresh) this.indexCache = { mtimeMs: st.mtimeMs, size: st.size, idx: parsed };
        return parsed;
      }
      throw new Error('unexpected index shape');
    } catch {
      // A corrupt or unreadable index must not brick every future fetch;
      // quarantine and rebuild.
      const quarantine = `${this.indexPath}.corrupt-${randomUUID().slice(0, 8)}`;
      await fs.rename(this.indexPath, quarantine).catch(() => {});
      this.indexCache = null;
      return this.emptyIndex();
    }
  }

  private async writeIndex(mutate: (idx: IndexFile) => void | Promise<void>): Promise<void> {
    const task = this.writeQueue.then(async () => {
      const idx = await this.readIndex({ fresh: true });
      await mutate(idx);
      const tmp = `${this.indexPath}.tmp-${randomUUID()}`;
      const { by_path: _derived, ...persisted } = idx;
      await fs.writeFile(tmp, JSON.stringify(persisted, null, 2) + '\n', 'utf8');
      await fs.rename(tmp, this.indexPath);
      this.indexCache = null;
    });
    this.writeQueue = task.catch(() => {});
    await task;
  }

  async lookup(host: string, remotePath: string): Promise<IndexEntry | undefined> {
    const idx = await this.readIndex();
    return idx.entries[host]?.[remotePath];
  }

  /** Mutate the index entry of one host+remote path (e.g. after relocating a copy). */
  async updateEntry(host: string, remotePath: string, mutate: (entry: IndexEntry) => void): Promise<void> {
    await this.writeIndex((idx) => {
      const entry = idx.entries[host]?.[remotePath];
      if (entry) mutate(entry);
    });
  }

  /** Local path of the cached copy of `sha256`, when it still exists on disk. */
  async hasArtifact(sha256: string): Promise<string | undefined> {
    const idx = await this.readIndex();
    for (const p of idx.by_sha[sha256] ?? []) {
      try {
        await fs.access(path.join(this.root, p));
        return p;
      } catch {
        /* gone — keep looking */
      }
    }
    return undefined;
  }

  async readMetadata(sha256: string): Promise<ArtifactMetadata | undefined> {
    try {
      const raw = await fs.readFile(path.join(this.metaDir, `${sha256}.json`), 'utf8');
      return JSON.parse(raw) as ArtifactMetadata;
    } catch {
      return undefined;
    }
  }

  /** Metadata for an artifact by its absolute local path (reverse lookup). */
  async metadataFor(localPath: string): Promise<ArtifactMetadata | undefined> {
    const idx = await this.readIndex();
    const rel = path.relative(this.root, localPath);
    const sha = idx.by_path[rel];
    return sha ? this.readMetadata(sha) : undefined;
  }

  async setDecompressed(sha256: string, link: { sha256: string; file_name: string }): Promise<void> {
    await this.updateMetadata(sha256, (meta) => {
      meta.decompressed = link;
    });
  }

  async setDerivedFrom(sha256: string, from: { sha256: string; file_name: string }): Promise<void> {
    await this.updateMetadata(sha256, (meta) => {
      meta.derived_from = from;
    });
  }

  private async updateMetadata(sha256: string, mutate: (meta: ArtifactMetadata) => void): Promise<void> {
    const task = this.metaQueue.then(async () => {
      const meta = await this.readMetadata(sha256);
      if (!meta) return;
      mutate(meta);
      await this.writeMetadata(sha256, meta);
    });
    this.metaQueue = task.catch(() => {});
    await task;
  }

  private async writeMetadata(sha256: string, meta: ArtifactMetadata): Promise<void> {
    const tmp = path.join(this.metaDir, `.tmp-${randomUUID()}`);
    await fs.writeFile(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, path.join(this.metaDir, `${sha256}.json`));
  }

  /** A fresh scratch file under <internals>/tmp/ for intermediate work. */
  async tmpFile(prefix: string): Promise<string> {
    await fs.mkdir(this.tmpDir, { recursive: true });
    return path.join(this.tmpDir, `${prefix}-${randomUUID()}`);
  }

  /** Stable directory for a resumable partial download of host+remotePath. */
  partialDir(host: string, remotePath: string): string {
    const key = randomKey(`${host}\0${remotePath}`);
    return path.join(this.tmpDir, `partial-${key}`);
  }

  /**
   * Choose the src/[/dest_dir] path for an artifact: reuse an existing copy
   * of the same content when it already carries this file name in that
   * directory; a colliding different content takes <name>.<sha8>. Returns
   * the workspace-relative path.
   */
  private async place(fileName: string, sha256: string, destDir?: string): Promise<string> {
    const idx = await this.readIndex();
    const dir = destDir ? `src/${destDir}` : 'src';
    const sha8 = sha256.slice(0, 8);
    const sameName = new RegExp(`^${escapeRegExp(fileName)}(?:\\.${sha8}(?:-\\d+)?)?$`);
    for (const known of idx.by_sha[sha256] ?? []) {
      if (path.dirname(known) === dir && sameName.test(path.basename(known))) {
        try {
          await fs.access(path.join(this.root, known));
          return known;
        } catch {
          /* recorded copy is gone — keep looking */
        }
      }
    }
    let rel = `${dir}/${fileName}`;
    if (await exists(path.join(this.root, rel))) {
      rel = `${dir}/${fileName}.${sha8}`;
      let n = 2;
      while (await exists(path.join(this.root, rel))) {
        rel = `${dir}/${fileName}.${sha8}-${n++}`;
      }
    }
    return rel;
  }

  async importFile(
    tmpPath: string,
    meta: ImportMeta,
    opts: { updateIndex?: boolean; destDir?: string } = {},
  ): Promise<{ localPath: string; metadata: ArtifactMetadata }> {
    const task = this.importQueue.then(() => this.importFileUnlocked(tmpPath, meta, opts));
    this.importQueue = task.catch(() => {});
    return task;
  }

  private async importFileUnlocked(
    tmpPath: string,
    meta: ImportMeta,
    opts: { updateIndex?: boolean; destDir?: string },
  ): Promise<{ localPath: string; metadata: ArtifactMetadata }> {
    await this.init();
    const rel = await this.place(meta.fileName, meta.sha256, opts.destDir);
    const localPath = path.join(this.root, rel);
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    try {
      await fs.rename(tmpPath, localPath);
    } catch {
      await fs.copyFile(tmpPath, localPath);
    }

    const fetchedAt = new Date().toISOString();
    const record: ArtifactMetadata = {
      sha256: meta.sha256,
      src_path: rel,
      size: meta.size,
      mtime: meta.mtime,
      fetched_at: fetchedAt,
      target: meta.target,
      remote_path: meta.remote_path,
      file_name: meta.fileName,
    };
    const metaTask = this.metaQueue.then(() => this.writeMetadata(meta.sha256, record));
    this.metaQueue = metaTask.catch(() => {});
    await metaTask;

    await this.writeIndex((idx) => {
      const known = idx.by_sha[meta.sha256] ?? [];
      if (!known.includes(rel)) known.push(rel);
      idx.by_sha[meta.sha256] = known;
      if (opts.updateIndex !== false) {
        (idx.entries[meta.target] ??= {})[meta.remote_path] = {
          src_path: rel,
          sha256: meta.sha256,
          size: meta.size,
          mtime: meta.mtime,
          fetched_at: fetchedAt,
        };
      }
    });
    return { localPath, metadata: record };
  }

  /**
   * Make sure a copy of `sha256` named `fileName` exists under src/[/dest_dir],
   * copying it from any existing location when needed. Returns the
   * workspace-relative path of that copy.
   */
  async ensurePlacement(sha256: string, fileName: string, destDir?: string): Promise<string> {
    await this.init();
    const rel = await this.place(fileName, sha256, destDir);
    const target = path.join(this.root, rel);
    if (await exists(target)) return rel;
    const sourceRel = await this.hasArtifact(sha256);
    if (!sourceRel) throw new Error(`artifact ${sha256} is not on disk`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(this.root, sourceRel), target);
    await this.writeIndex((idx) => {
      const known = idx.by_sha[sha256] ?? [];
      if (!known.includes(rel)) known.push(rel);
      idx.by_sha[sha256] = known;
    });
    return rel;
  }
}

function exists(p: string): Promise<boolean> {
  return fs
    .access(p)
    .then(() => true)
    .catch(() => false);
}

function byPathFrom(bySha: Record<string, string[]>): Record<string, string> {
  const byPath: Record<string, string> = {};
  for (const [sha, paths] of Object.entries(bySha)) {
    for (const p of paths) byPath[p] = sha;
  }
  return byPath;
}

function randomKey(s: string): string {
  // Lightweight FNV-1a; only used for stable partial-dir naming.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
