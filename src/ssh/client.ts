import type { ArtifactStore } from '../cache/store.js';
import { fetchDeps as runFetchDeps, fetchDir as runFetchDir, resolveSymbol as runResolveSymbol } from './deps-runner.js';
import { fetchFile } from './fetch.js';
import * as query from './query.js';
import { SshSession } from './session.js';
import type {
  DepsResult,
  DirFetchOptions,
  DirFetchResult,
  FetchResult,
  FindOptions,
  FindResult,
  GrepOptions,
  GrepResult,
  ListResult,
  ProbeResult,
  ProgressFn,
  ResolveResult,
  SshClientOptions,
  StatResult,
} from './types.js';

export type {
  DepFetchEntry,
  DepsResult,
  DirFetchEntry,
  DirFetchOptions,
  DirFetchResult,
  FetchResult,
  FileType,
  FindOptions,
  FindResult,
  GrepOptions,
  GrepResult,
  ListEntry,
  ListResult,
  ProbeResult,
  ProgressFn,
  ResolveResult,
  SshClientOptions,
  StatResult,
  SymbolResolution,
} from './types.js';

export { sftpQuote } from './fetch.js';

/**
 * Host-facing facade over the ssh modules: transport/session, read-only
 * queries, artifact fetch and dependency closure. The public surface is the
 * nine MCP tools plus statMany; behavior lives in the sibling modules so
 * each can be tested and evolved independently.
 */
export class SshClient {
  private readonly session: SshSession;

  constructor(store: ArtifactStore, opts: SshClientOptions = {}) {
    this.session = new SshSession(store, opts);
  }

  probe(host: string): Promise<ProbeResult> {
    return this.session.probe(host);
  }

  stat(host: string, remotePath: string): Promise<StatResult> {
    return query.stat(this.session, host, remotePath);
  }

  statMany(host: string, remotePaths: string[]): Promise<Array<StatResult | null>> {
    return query.statMany(this.session, host, remotePaths);
  }

  list(host: string, remotePath: string): Promise<ListResult> {
    return query.list(this.session, host, remotePath);
  }

  find(host: string, remotePath: string, opts: FindOptions = {}): Promise<FindResult> {
    return query.find(this.session, host, remotePath, opts);
  }

  grep(host: string, remotePath: string, pattern: string, opts: GrepOptions = {}): Promise<GrepResult> {
    return query.grep(this.session, host, remotePath, pattern, opts);
  }

  fetch(
    host: string,
    remotePathOrCandidates: string | string[],
    maxBytes?: number,
    onProgress?: ProgressFn,
  ): Promise<FetchResult> {
    return fetchFile(this.session, host, remotePathOrCandidates, maxBytes, onProgress);
  }

  fetchDeps(
    host: string,
    localPath: string,
    opts: { extraDirs?: string[]; skip?: string[]; maxBytes?: number; maxDepth?: number } = {},
  ): Promise<DepsResult> {
    return runFetchDeps(this.session, host, localPath, opts);
  }

  fetchDir(host: string, remotePath: string, opts: DirFetchOptions = {}): Promise<DirFetchResult> {
    return runFetchDir(this.session, host, remotePath, opts);
  }

  resolveSymbol(
    host: string,
    localPath: string,
    symbols: string[],
    opts: { skip?: string[]; extraDirs?: string[]; maxBytes?: number; maxDepth?: number } = {},
  ): Promise<ResolveResult> {
    return runResolveSymbol(this.session, host, localPath, symbols, opts);
  }
}
