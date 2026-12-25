---
description: Upload a local file or directory to a remote host
argument-hint: <project-dir> <ssh-host> <local-path> [remote-path] [--dir] [--no-overwrite]
---

# re-ssh push

Parse `$ARGUMENTS` as `<project-dir> <ssh-host> <local-path> [remote-path]`;
`--dir` selects the directory form and `--no-overwrite` skips existing remote
files. Without `remote-path` the upload lands in `~/workdir-<project>/` on the
remote (created on demand; the result returns the absolute path).

- File → `ssh_push` with `{ project_dir, host, local_path, remote_path?, overwrite }`.
- `--dir` → `ssh_push_dir` with `{ project_dir, host, local_dir, remote_dir?, overwrite }`;
  `pattern`, `max_files` and `max_total_bytes` bound the upload.

Report `status` / per-file `status`, `remote_size`, `verify` and
`duration_ms`; `size_mismatch` or `failed` entries need a retry.
