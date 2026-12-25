---
description: Upload a local file or directory to a remote host
argument-hint: <ssh-host> <local-path> <remote-path> [--dir] [--no-overwrite]
---

# re-ssh push

Parse `$ARGUMENTS` as `<ssh-host> <local-path> <remote-path>`; `--dir`
selects the directory form and `--no-overwrite` skips existing remote files.

- File → `ssh_push` with `{ host, local_path, remote_path, overwrite }`.
- `--dir` → `ssh_push_dir` with `{ host, local_dir, remote_dir, overwrite }`;
  `pattern`, `max_files` and `max_total_bytes` bound the upload.

Report `status` / per-file `status`, `remote_size`, `verify` and
`duration_ms`; `size_mismatch` or `failed` entries need a retry.
