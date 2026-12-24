# re-ssh-util

通过 SSH/SFTP 从远程主机发现、下载并缓存二进制文件，供本地 REA / IDA 分析的 MCP server。
提供 9 个 MCP 工具（7 个 SSH/SFTP + 2 个依赖/符号解析）和 `/re-ssh-*` 命令，
覆盖远程文件获取、缓存与本地依赖/符号解析。

## 环境要求

- Node ≥ 18，`ssh` / `sftp` 可用。
- 远程主机通过 `~/.ssh/config` 别名访问，支持密钥或 SSH Agent 免密登录；MCP 使用 `BatchMode=yes`。
- 下载文件交给宿主的 REA MCP 与 ida-mcp 分析。
- 用 `ssh <host> echo ok` 验证免密登录。

## 安装

通过 npm 安装：

```json
{
  "mcpServers": {
    "re-ssh-util": {
      "command": "npx",
      "args": ["-y", "re-ssh-util@0.1.0"]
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
| `/re-ssh-triage <host> <path> [objective]` | — | probe → stat → fetch → deps → symbols |

下载支持断点续传、流式 SHA-256、候选路径探测、gzip/xz/zstd/bzip2 自动解压和进度通知。
依赖/符号解析支持 ELF、PE、Mach-O；远端 Windows 自动改用 PowerShell。

## 数据与缓存

默认数据根为启动时的当前目录；`RE_SSH_UTIL_DATA` 可显式覆盖。
下载原件、解压副本、分析产物和索引都在其中；缓存按 host + path + size + mtime 命中。
主机白名单可用 `RE_SSH_UTIL_HOSTS` 或 `<数据根>/hosts.json`；都未配置时允许任意别名。

### 环境变量

| 变量 | 作用（默认值） |
|---|---|
| `RE_SSH_UTIL_DATA` | 数据根（默认启动时的当前目录） |
| `RE_SSH_UTIL_HOSTS` | 逗号分隔的主机白名单；`hosts.json` 优先 |
| `RE_SSH_UTIL_SSH` / `RE_SSH_UTIL_SFTP` | ssh / sftp 路径（`PATH`） |
| `RE_SSH_UTIL_CONNECT_TIMEOUT` | 连接超时秒数（10，范围 1–120） |
| `RE_SSH_UTIL_FETCH_TIMEOUT_MS` | 下载超时毫秒（110000） |
| `RE_SSH_UTIL_MAX_BYTES` | 单文件上限（512 MiB） |
| `RE_SSH_UTIL_NO_DECOMPRESS` | `1` 关闭自动解压 |
| `RE_SSH_UTIL_DECOMPRESS_TIMEOUT_MS` | 解压超时毫秒（180000） |
| `RE_SSH_UTIL_MAX_DECOMPRESSED_BYTES` | 解压输出上限（2 GiB） |
| `RE_SSH_UTIL_NO_CONTROL` | `1` 关闭 ControlMaster |

## 开发

```bash
npm ci
npm run build
npm pack --dry-run --ignore-scripts
```

修改源码后运行 `npm run build`，并提交更新后的 `dist/server.js`。

## 许可

AGPL-3.0-only，见 `LICENSE`。
