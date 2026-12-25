import type { ArtifactStore } from '../cache/store.js';
import { fetchDeps as runFetchDeps, fetchDir as runFetchDir, resolveSymbol as runResolveSymbol } from './deps-runner.js';
import { execRemote } from './exec.js';
import { fetchFile } from './fetch.js';
import { hashMany } from './hash.js';
import { pushDir as runPushDir, pushFile } from './push.js';
import * as query from './query.js';
import { SshSession } from './session.js';
import type {
  DepsResult,
  DepsOptions,
  DirFetchOptions,
  DirFetchResult,
  ExecOptions,
  ExecResult,
  FetchResult,
  FindOptions,
  FindResult,
  GrepOptions,
  GrepResult,
  HashAlgorithm,
  HashResult,
  ListResult,
  ListOptions,
  ProbeResult,
  ProgressFn,
  PushDirOptions,
  PushDirResult,
  PushOptions,
  PushResult,
  ResolveResult,
  SshClientOptions,
  StatResult,
} from './types.js';

/**
 * Host-facing facade over the ssh modules: transport/session, read-only
 * queries, remote execution, uploads, artifact fetch and dependency closure.
 * The public surface is the MCP tools; behavior lives in the
 * sibling modules so each can be tested and evolved independently.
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

  list(host: string, remotePath: string, opts: ListOptions = {}): Promise<ListResult> {
    return query.list(this.session, host, remotePath, opts);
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
    opts: { maxBytes?: number; destDir?: string; onProgress?: ProgressFn } = {},
  ): Promise<FetchResult> {
    return fetchFile(
      this.session,
      host,
      remotePathOrCandidates,
      opts.maxBytes,
      opts.onProgress,
      undefined,
      opts.destDir,
    );
  }

  exec(host: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    return execRemote(this.session, host, command, opts);
  }

  push(host: string, localPath: string, remotePath: string, opts: PushOptions = {}): Promise<PushResult> {
    return pushFile(this.session, host, localPath, remotePath, opts);
  }

  pushDir(host: string, localDir: string, remoteDir: string, opts: PushDirOptions = {}): Promise<PushDirResult> {
    return runPushDir(this.session, host, localDir, remoteDir, opts);
  }

  hash(host: string, paths: string[], algorithm: HashAlgorithm = 'sha256', timeoutS?: number): Promise<HashResult> {
    return hashMany(this.session, host, paths, algorithm, timeoutS);
  }

  fetchDeps(
    host: string,
    localPath: string,
    opts: DepsOptions = {},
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
    opts: DepsOptions = {},
  ): Promise<ResolveResult> {
    return runResolveSymbol(this.session, host, localPath, symbols, opts);
  }
}
