import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../dist/server.js';

// Fake ssh: the remote command is the last argument; fixtures come from env.
const SSH_SHIM = `#!/bin/sh
cmd=""
for a in "$@"; do cmd="$a"; done
case "$cmd" in
  "uname -s") echo Linux; exit 0 ;;
  *"__ARRE_OK__"*) echo __ARRE_OK__; exit 0 ;;
  *"__ARRE_HASH__"*)
    i=0
    while [ "$i" -lt "\${SHIM_HASH_COUNT:-0}" ]; do
      echo "__ARRE_HASH__$i|$(printf 'a%.0s' $(seq 1 64))|1024"
      i=$((i+1))
    done
    exit 0 ;;
  *"__ARRE_STAT__"*)
    i=0
    while [ "$i" -lt "\${SHIM_STAT_COUNT:-0}" ]; do
      echo "__ARRE_STAT__$i|1|regular file|1024|1700000000"
      i=$((i+1))
    done
    exit 0 ;;
  *"ls -la"*) cat "$SHIM_LS"; exit 0 ;;
  *"test -d"*) exit 0 ;;
  *"__ARRE_HOME__"*) echo "__ARRE_HOME__/home/tester"; exit 0 ;;
  *"mkdir -p"*|*"New-Item"*) printf '%s\\n' "$cmd" >> "$SHIM_LOG"; exit 0 ;;
  *)
    printf '%s\\n' "$cmd" >> "$SHIM_LOG"
    printf '%s' "\${SHIM_EXEC_STDOUT:-EXEC_OK}"
    printf '%s' "\${SHIM_EXEC_STDERR:-}" >&2
    exit "\${SHIM_EXEC_CODE:-0}" ;;
esac
`;

const SFTP_SHIM = `#!/bin/sh
batch=$(cat)
printf '%s\\n' "$batch" >> "$SHIM_SFTP_LOG"
case "$batch" in
  get*)
    dest=$(printf '%s\\n' "$batch" | sed -E 's/^get -a "[^"]*" "(.*)"$/\\1/')
    printf '%s' "\${SHIM_SFTP_PAYLOAD:-payload}" > "$dest"
    ;;
esac
exit 0
`;

const LS_FIXTURE = `total 8
-rw-r--r-- 1 root root 1024 1700000000 a.sys
drwxr-xr-x 2 root root 4096 1700000000 subdir
-rw-r--r-- 1 root root 2048 1700000001 b.dll
-rw-r--r-- 1 root root 4096 1700000002 c.sys
-rw-r--r-- 1 root root 1024 1700000003 d.SYS
`;

async function setup(t, env = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 're-ssh-util-test-'));
  const sshBin = path.join(dir, 'ssh');
  const sftpBin = path.join(dir, 'sftp');
  const log = path.join(dir, 'ssh.log');
  const sftpLog = path.join(dir, 'sftp.log');
  const ls = path.join(dir, 'ls.txt');
  const project = path.join(dir, 'project');
  await fs.writeFile(sshBin, SSH_SHIM, { mode: 0o755 });
  await fs.writeFile(sftpBin, SFTP_SHIM, { mode: 0o755 });
  await fs.writeFile(ls, LS_FIXTURE);
  await fs.mkdir(project);

  const previous = { ...process.env };
  Object.assign(process.env, { SHIM_LOG: log, SHIM_SFTP_LOG: sftpLog, SHIM_LS: ls, RE_SSH_UTIL_NO_CONTROL: '1' }, env);

  const server = buildServer({ sshBin, sftpBin, connectTimeoutS: 2, fetchTimeoutMs: 5000 });
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  t.after(async () => {
    await client.close();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? '';
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    return { isError: Boolean(res.isError), ...parsed };
  };
  const read = (file) => fs.readFile(file, 'utf8').catch(() => '');
  return { call, dir, project, readLog: () => read(log), readSftp: () => read(sftpLog) };
}

test('ssh_list filters by glob and pages a directory', async (t) => {
  const { call } = await setup(t);
  const page = await call('ssh_list', { host: 'h', path: '/Windows/System32', glob: '*.sys', limit: 1 });
  assert.equal(page.ok, true);
  assert.equal(page.total, 2);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].name, 'a.sys');
  assert.equal(page.next_offset, 1);

  const all = await call('ssh_list', { host: 'h', path: '/Windows/System32', limit: 3 });
  assert.equal(all.total, 5);
  assert.equal(all.truncated, true);
  assert.equal(all.next_offset, 3);
});

test('ssh_hash parses one batched round-trip', async (t) => {
  const { call } = await setup(t, { SHIM_HASH_COUNT: '2' });
  const r = await call('ssh_hash', { host: 'h', paths: ['/a', '/b'] });
  assert.equal(r.ok, true);
  assert.equal(r.files.length, 2);
  assert.equal(r.files[0].hash.length, 64);
  assert.equal(r.files[1].size, 1024);
  assert.equal(r.counts.hashed, 2);
});

test('ssh_exec returns the exit code and flags a truncated stdout', async (t) => {
  const { call, project } = await setup(t, { SHIM_EXEC_STDOUT: 'x'.repeat(5000), SHIM_EXEC_CODE: '3' });
  const r = await call('ssh_exec', { host: 'h', project_dir: project, command: 'echo hi', max_output_bytes: 1024 });
  assert.equal(r.ok, true);
  assert.equal(r.exit_code, 3);
  assert.equal(r.stdout.length, 1024);
  assert.equal(r.stdout_truncated, true);
  assert.equal(r.shell, 'sh');
  const audit = (await fs.readFile(path.join(project, '.re-ssh-util', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n');
  assert.equal(JSON.parse(audit[0]).tool, 'ssh_exec');
  assert.equal(JSON.parse(audit[0]).exit_code, 3);
});

test('ssh_exec is refused when RE_SSH_UTIL_NO_EXEC=1', async (t) => {
  const { call, project } = await setup(t, { RE_SSH_UTIL_NO_EXEC: '1' });
  const r = await call('ssh_exec', { host: 'h', project_dir: project, command: 'echo hi' });
  assert.equal(r.isError, true);
  assert.equal(r.error.code, 'EXEC_DISABLED');
});

test('ssh_push creates the parent, puts the file and verifies by size', async (t) => {
  const { call, dir, project, readLog, readSftp } = await setup(t, { SHIM_STAT_COUNT: '1' });
  const local = path.join(dir, 'poc.bin');
  await fs.writeFile(local, Buffer.alloc(1024));
  const r = await call('ssh_push', {
    host: 'h',
    project_dir: project,
    local_path: local,
    remote_path: '/opt/poc/poc.bin',
  });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'uploaded');
  assert.equal(r.remote_size, 1024);
  assert.equal(r.verify, 'size');
  assert.match(await readLog(), /mkdir -p -- '\/opt\/poc'/);
  assert.match(await readSftp(), /^put ".*poc\.bin" "\/opt\/poc\/poc\.bin"\n$/m);
});

test('ssh_push_dir uploads in one batch and stats every target', async (t) => {
  const { call, dir, project, readSftp } = await setup(t, { SHIM_STAT_COUNT: '3' });
  const src = path.join(dir, 'tree');
  await fs.mkdir(path.join(src, 'sub'), { recursive: true });
  for (const name of ['a.c', 'b.c', 'sub/c.c']) {
    await fs.writeFile(path.join(src, name), Buffer.alloc(1024));
  }
  const r = await call('ssh_push_dir', {
    host: 'h',
    project_dir: project,
    local_dir: src,
    remote_dir: '/opt/src',
  });
  assert.equal(r.ok, true);
  assert.equal(r.counts.uploaded, 3);
  assert.equal(r.total_bytes, 3072);
  assert.equal(((await readSftp()).match(/^-put /gm) ?? []).length, 3);
});

test('ssh_fetch rejects a dest_dir outside src/', async (t) => {
  const { call, project } = await setup(t);
  const up = await call('ssh_fetch', { host: 'h', project_dir: project, path: '/x/y.bin', dest_dir: '../elsewhere' });
  assert.equal(up.isError, true);
  assert.equal(up.error.code, 'INVALID_INPUT');
  const abs = await call('ssh_fetch', { host: 'h', project_dir: project, path: '/x/y.bin', dest_dir: '/etc' });
  assert.equal(abs.isError, true);
  assert.equal(abs.error.code, 'INVALID_INPUT');
});

test('ssh_fetch lands under src/<dest_dir>/ and keeps by_path out of index.json', async (t) => {
  const { call, project } = await setup(t, { SHIM_SFTP_PAYLOAD: 'hello', SHIM_STAT_COUNT: '1' });
  const r = await call('ssh_fetch', {
    host: 'h',
    project_dir: project,
    path: '/x/hello.txt',
    dest_dir: 'targets',
  });
  assert.equal(r.ok, true);
  assert.equal(r.local_path, path.join(project, 'src', 'targets', 'hello.txt'));
  assert.equal(await fs.readFile(r.local_path, 'utf8'), 'hello');
  const index = JSON.parse(await fs.readFile(path.join(project, '.re-ssh-util', 'index.json'), 'utf8'));
  assert.equal('by_path' in index, false);
  assert.equal(index.entries.h['/x/hello.txt'].src_path, 'src/targets/hello.txt');
});

test('ssh_push defaults remote_path to ~/workdir-<project>/<name>', async (t) => {
  const { call, dir, project, readLog } = await setup(t, { SHIM_STAT_COUNT: '1' });
  const local = path.join(dir, 'poc.bin');
  await fs.writeFile(local, Buffer.alloc(1024));
  const r = await call('ssh_push', { host: 'h', project_dir: project, local_path: local });
  assert.equal(r.ok, true);
  assert.equal(r.remote_path, '/home/tester/workdir-project/poc.bin');
  assert.match(await readLog(), /mkdir -p -- '\/home\/tester\/workdir-project'/);
});

test('project_dir is required and $HOME is rejected', async (t) => {
  const { call, dir } = await setup(t);
  const local = path.join(dir, 'poc.bin');
  await fs.writeFile(local, Buffer.alloc(16));
  const missing = await call('ssh_push', { host: 'h', local_path: local });
  assert.equal(missing.isError, true);
  const home = await call('ssh_push', { host: 'h', project_dir: os.homedir(), local_path: local });
  assert.equal(home.isError, true);
  assert.equal(home.error.code, 'INVALID_INPUT');
});
