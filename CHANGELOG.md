# Changelog

## 0.2.1

- 破坏性变更：写本地文件或留审计的 7 个工具必填 `project_dir`，本地状态（`src/`、`.re-ssh-util/`）按项目隔离；移除 `RE_SSH_UTIL_DATA`、cwd 回退和 `hosts.json`。
- `ssh_push` / `ssh_push_dir` 的 `remote_path` / `remote_dir` 可省略，默认落远端 `~/workdir-<项目名>/`。
- ControlMaster 套接字移到系统临时目录。

## 0.2.0

- 新增 `ssh_exec`（超时 / 输出上限 / 进度通知）与 `audit.jsonl` 审计日志。
- 新增 `ssh_push` / `ssh_push_dir`（sftp 上传、远端建目录、size / sha256 校验）与 `ssh_hash`（批量校验和）。
- `ssh_list` 支持 `glob` 过滤与分页；`ssh_fetch` 新增 `dest_dir`。
- sftp 按主机串行化；`RE_SSH_UTIL_NO_EXEC` / `RE_SSH_UTIL_NO_PUSH` 可关闭写操作。
- 增加 `npm test`（假 ssh/sftp 的 MCP 集成测试）。

## 0.1.0

- 首个版本：9 个 MCP 工具（SSH/SFTP 文件获取、ELF/PE/Mach-O 依赖与符号解析）。
- `/re-ssh-*` 命令组。
- 提供 `npx re-ssh-util@0.1.0` 入口与 npm 发布配置。
