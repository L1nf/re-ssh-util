import { ArtifactStore, resolveProjectDir } from '../cache/store.js';
import { fetchDeps as runFetchDeps, fetchDir as runFetchDir, resolveSymbol as runResolveSymbol } from './deps-runner.js';
import { execRemote } from './exec.js';
import { fetchFile } from './fetch.js';
import { hashMany } from './hash.js';
import { pushDir as runPushDir, pushFile } from './push.js';
import * as query from './query.js';
import { SshSession } from './session.js';
import type {
  DepsOptions,
  DepsResult,
  DirFetchOptions,
  DirFetchResult,
  ExecOptions,
  ExecResult,
  FetchOptions,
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
 * Tools with local side effects name their project directory; one
 * ArtifactStore is created per project and reused across calls.
 */
export class SshClient {
  private readonly session: SshSession;
  private readonly stores = new Map<string, ArtifactStore>();

  constructor(opts: SshClientOptions = {}) {
    this.session = new SshSession(opts);
  }

  /** ArtifactStore for a validated project directory, one instance per project. */
  private async storeFor(projectDir: string): Promise<ArtifactStore> {
    const dir = await resolveProjectDir(projectDir);
    const store = this.stores.get(dir);
    if (!store) {
      const created = new ArtifactStore(dir);
      this.stores.set(dir, created);
      return created;
    }
    return store;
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

  async fetch(
    host: string,
    projectDir: string,
    remotePathOrCandidates: string | string[],
    opts: FetchOptions = {},
  ): Promise<FetchResult> {
    return fetchFile(this.session, await this.storeFor(projectDir), host, remotePathOrCandidates, opts);
  }

  async exec(host: string, projectDir: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    return execRemote(this.session, await this.storeFor(projectDir), host, command, opts);
  }

  async push(
    host: string,
    projectDir: string,
    localPath: string,
    remotePath: string | undefined,
    opts: PushOptions = {},
  ): Promise<PushResult> {
    return pushFile(this.session, await this.storeFor(projectDir), host, localPath, remotePath, opts);
  }

  async pushDir(
    host: string,
    projectDir: string,
    localDir: string,
    remoteDir: string | undefined,
    opts: PushDirOptions = {},
  ): Promise<PushDirResult> {
    return runPushDir(this.session, await this.storeFor(projectDir), host, localDir, remoteDir, opts);
  }

  hash(host: string, paths: string[], algorithm: HashAlgorithm = 'sha256', timeoutS?: number): Promise<HashResult> {
    return hashMany(this.session, host, paths, algorithm, timeoutS);
  }

  async fetchDeps(
    host: string,
    projectDir: string,
    localPath: string,
    opts: DepsOptions = {},
  ): Promise<DepsResult> {
    return runFetchDeps(this.session, await this.storeFor(projectDir), host, localPath, opts);
  }

  async fetchDir(
    host: string,
    projectDir: string,
    remotePath: string,
    opts: DirFetchOptions = {},
  ): Promise<DirFetchResult> {
    return runFetchDir(this.session, await this.storeFor(projectDir), host, remotePath, opts);
  }

  async resolveSymbol(
    host: string,
    projectDir: string,
    localPath: string,
    symbols: string[],
    opts: DepsOptions = {},
  ): Promise<ResolveResult> {
    return runResolveSymbol(this.session, await this.storeFor(projectDir), host, localPath, symbols, opts);
  }
}
