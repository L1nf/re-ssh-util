---
description: Stat a remote file or directory, or list a remote directory
argument-hint: <ssh-host> <remote-path>
---

# re-ssh stat

Parse `$ARGUMENTS` as `<ssh-host> <remote-path>`.

Call `ssh_stat` with `{ host, path }`:
- `exists: false` → report the missing path.
- directory → also call `ssh_list` and summarize entries (name, type, size, mtime);
  a large directory comes back as one page — pass `glob` to narrow it, or
  `offset: next_offset` to continue.
- otherwise report type, size, mtime, readability and symlink `target`.

Use `re-ssh-find` when the exact path is unknown.
