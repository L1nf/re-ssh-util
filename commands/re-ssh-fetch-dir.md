---
description: Batch-fetch files from a remote directory under count and byte budgets
argument-hint: <project-dir> <ssh-host> <remote-dir> [pattern] [max-files]
---

# re-ssh fetch-dir

Parse `$ARGUMENTS` as `<project-dir> <ssh-host> <remote-dir> [pattern] [max-files]`.

Call `ssh_fetch_dir` with `{ project_dir, host, path, pattern?, max_files? }`. Report
per-file status, `counts`, `total_bytes` and `truncated`; a `skipped` file is
over budget.
