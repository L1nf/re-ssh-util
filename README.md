# re-ssh-util

通过 SSH/SFTP 在远程主机上执行命令、传输文件、发现并缓存二进制文件，供本地 REA / IDA 分析的 MCP server。
提供 13 个 MCP 工具（11 个 SSH/SFTP + 2 个依赖/符号解析）和 12 个 `/re-ssh-*` 命令。

## 环境要求

- Node ≥ 18，`ssh` / `sftp` 可用。
- 远程主机通过 `~/.ssh/config` 别名访问，支持密钥或 SSH Agent 免密登录；MCP 使用 `BatchMode=yes`。
- 目标主机默认是已保存恢复快照的测试虚拟机，`ssh_exec` / `ssh_push` 可直接在其上执行命令和写入文件。
- 下载文件交给宿主的 REA MCP 与 ida-mcp 分析。
- 用 `ssh <host> echo ok` 验证免密登录。

## 安装

通过 npm 安装：

```json
{
  "mcpServers": {
    "re-ssh-util": {
      "command": "npx",
      "args": ["-y", "re-ssh-util"]
    }
  }
}
```

从源码或插件目录安装：

1. 注册 `.mcp.json` 的 `re-ssh-util`（stdio：`node <插件根>/dist/server.js`）。
2. 按宿主格式放置 `commands/*.md`（`$ARGUMENTS` 占位）。

`.mcp.json` 用 `${CLAUDE_PLUGIN_ROOT}` 表示插件根；Claude Code / Magpie 可直接识别，
VS Code/Cursor 替换为 `${workspaceFolder}`，其他宿主用绝对路径。

## 工具与命令

| 命令 | 工具 | 作用 |
| --- | --- | --- |
| `/re-ssh-probe <host>` | `ssh_probe` | SSH 连通性 + SFTP 可用性 |
| `/re-ssh-stat <host> <path>` | `ssh_stat` / `ssh_list` | 路径 stat / 目录列表 |
| `/re-ssh-find <host> <dir> [pattern] [depth]` | `ssh_find` | 有边界文件名搜索 |
| `/re-ssh-grep <host> <dir> <pattern> [--regex]` | `ssh_grep` | 有边界内容搜索 |
| `/re-ssh-fetch <project> <host> <path> [candidate...]` | `ssh_fetch` | SFTP 下载、缓存、自动解压 |
| `/re-ssh-fetch-deps <project> <host> <local-path> [depth] [skip...]` | `ssh_fetch_deps` | 依赖闭包追踪 |
| `/re-ssh-resolve <project> <host> <local-path> <symbol...>` | `ssh_resolve_symbol` | 符号级跨库解析 |
| `/re-ssh-fetch-dir <project> <host> <dir> [pattern] [max-files]` | `ssh_fetch_dir` | 目录批量获取 |
| `/re-ssh-exec <project> <host> <command>` | `ssh_exec` | 远程执行命令，返回退出码 / 输出 / 耗时 |
| `/re-ssh-push <project> <host> <local-path> [remote-path]` | `ssh_push` / `ssh_push_dir` | SFTP 上传，size / sha256 校验 |
| `/re-ssh-hash <host> <path...>` | `ssh_hash` | 远程批量校验和 |
| `/re-ssh-triage <project> <host> <path> [objective]` | — | probe → stat → fetch → deps → symbols |

`ssh_exec` 在 POSIX 远端走登录 shell；`ssh_list` 按 `glob` 过滤后分页；依赖/符号解析支持 ELF、PE、Mach-O。
远端为 Windows 时，所有远端命令自动改用 PowerShell。
上传时 `remote_path` 可省略或写相对路径：落在 `remote_dir` 下，默认 `~/workdir-<项目名>/`（远端自动创建，结果返回绝对路径）。

## 本地数据

写本地文件或留审计的工具（`ssh_exec`、`ssh_push`、`ssh_push_dir`、`ssh_fetch`、`ssh_fetch_dir`、`ssh_fetch_deps`、`ssh_resolve_symbol`）
必填 `project_dir`（项目绝对路径）；服务端没有任何默认目录，每次调用的本地状态都落在其中：

- 下载原件与解压副本：`<project_dir>/src/`，`dest_dir` 可指定子目录（如 `targets`），文件名取远端 basename。
- 索引、元数据、断点、审计：`<project_dir>/.re-ssh-util/`。缓存按 host + path + size + mtime 命中，按项目隔离。
- `ssh_exec` / `ssh_push` / `ssh_push_dir` 每次调用追加到 `<project_dir>/.re-ssh-util/audit.jsonl`。
- ControlMaster 套接字在系统临时目录（`$TMPDIR/re-ssh-util-<uid>/`），不含用户数据。

`project_dir` 必须是已存在的绝对目录，`$HOME` 和 `/` 会被拒绝。

### 环境变量

| 变量 | 作用（默认值） |
|---|---|
| `RE_SSH_UTIL_HOSTS` | 逗号分隔的主机白名单；未设置时允许任意别名 |
| `RE_SSH_UTIL_SSH` / `RE_SSH_UTIL_SFTP` | ssh / sftp 路径（`PATH`） |
| `RE_SSH_UTIL_CONNECT_TIMEOUT` | 连接超时秒数（10，范围 1–120） |
| `RE_SSH_UTIL_FETCH_TIMEOUT_MS` | sftp 传输超时毫秒，下载与上传（110000） |
| `RE_SSH_UTIL_MAX_BYTES` | 单文件上限（512 MiB） |
| `RE_SSH_UTIL_NO_DECOMPRESS` | `1` 关闭自动解压 |
| `RE_SSH_UTIL_DECOMPRESS_TIMEOUT_MS` | 解压超时毫秒（180000） |
| `RE_SSH_UTIL_MAX_DECOMPRESSED_BYTES` | 解压输出上限（2 GiB） |
| `RE_SSH_UTIL_NO_CONTROL` | `1` 关闭 ControlMaster |
| `RE_SSH_UTIL_NO_EXEC` | `1` 关闭 `ssh_exec` |
| `RE_SSH_UTIL_NO_PUSH` | `1` 关闭 `ssh_push` / `ssh_push_dir` |
| `RE_SSH_UTIL_MAX_PARALLEL` | 同一主机的并发 sftp 传输数（1，范围 1–8） |

## 开发

```bash
npm ci
npm run build
npm test
npm pack --dry-run --ignore-scripts
```

修改源码后运行 `npm test`（构建 + 假 ssh/sftp 的 MCP 集成测试），并提交更新后的 `dist/server.js`。

## 许可

AGPL-3.0-only，见 `LICENSE`。
