---
description: Stat a remote file or directory, or list a remote directory
argument-hint: <ssh-host> <remote-path>
---

# re-ssh stat

Parse `$ARGUMENTS` as `<ssh-host> <remote-path>`.

Call `ssh_stat` with `{ host, path }`:
- `exists: false` → report the missing path.
- directory → also call `ssh_list` and summarize entries (name, type, size, mtime).
- otherwise report type, size, mtime, readability and symlink `target`.

Use `re-ssh-find` when the exact path is unknown.
