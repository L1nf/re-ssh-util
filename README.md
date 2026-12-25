# re-ssh-util

通过 SSH/SFTP 在远程主机上执行命令、传输文件、发现并缓存二进制文件，供本地 REA / IDA 分析的 MCP server。
提供 13 个 MCP 工具（11 个 SSH/SFTP + 2 个依赖/符号解析）和 `/re-ssh-*` 命令。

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
| `/re-ssh-fetch <host> <path> [candidate...]` | `ssh_fetch` | SFTP 下载、缓存、自动解压 |
| `/re-ssh-fetch-deps <host> <local-path> [depth] [skip...]` | `ssh_fetch_deps` | 依赖闭包追踪 |
| `/re-ssh-resolve <host> <local-path> <symbol...>` | `ssh_resolve_symbol` | 符号级跨库解析 |
| `/re-ssh-fetch-dir <host> <dir> [pattern] [max-files]` | `ssh_fetch_dir` | 目录批量获取 |
| `/re-ssh-exec <host> <command>` | `ssh_exec` | 远程执行命令，返回退出码 / 输出 / 耗时 |
| `/re-ssh-push <host> <local-path> <remote-path>` | `ssh_push` / `ssh_push_dir` | SFTP 上传，size / sha256 校验 |
| `/re-ssh-hash <host> <path...>` | `ssh_hash` | 远程批量校验和 |
| `/re-ssh-triage <host> <path> [objective]` | — | probe → stat → fetch → deps → symbols |

`ssh_exec` 在 POSIX 远端走登录 shell；`ssh_list` 按 `glob` 过滤后分页；依赖/符号解析支持 ELF、PE、Mach-O。
远端为 Windows 时，所有远端命令自动改用 PowerShell。

## 数据与缓存

默认数据根为启动时的当前目录；`RE_SSH_UTIL_DATA` 可显式覆盖。
下载原件、解压副本和索引都在其中；缓存按 host + path + size + mtime 命中。
`ssh_fetch` 的 `dest_dir` 可指定 `src/` 下的子目录（如 `targets` 或 `pocvm3/C/Windows/System32`），文件名始终取远端 basename。
`ssh_exec` / `ssh_push` 的每次调用追加到 `<数据根>/.re-ssh-util/audit.jsonl`。
主机白名单可用 `RE_SSH_UTIL_HOSTS` 或 `<数据根>/hosts.json`；都未配置时允许任意别名。

### 环境变量

| 变量 | 作用（默认值） |
|---|---|
| `RE_SSH_UTIL_DATA` | 数据根（默认启动时的当前目录） |
| `RE_SSH_UTIL_HOSTS` | 逗号分隔的主机白名单；`hosts.json` 优先 |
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
