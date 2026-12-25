---
description: Download a remote file into the project's src/
argument-hint: <project-dir> <ssh-host> <remote-path> [candidate-path...]
---

# re-ssh fetch

Parse `$ARGUMENTS` as `<project-dir> <ssh-host> <remote-path> [candidate-path...] [--to <dir>]`.
`project-dir` is the absolute local project path: downloads land under its
`src/`, the cache and index under its `.re-ssh-util/`. There is no default.

- One path → call `ssh_fetch` with `{ project_dir, host, path }`.
- Several paths → `{ project_dir, host, candidates: [...] }`; the first existing candidate wins.
- `--to <dir>` → add `dest_dir`, a subdirectory under `src/` (e.g. `targets`).

Report `project_dir`, `local_path`, `sha256`, `size`, `cache_hit`, `dest_dir`,
`resolved_via`, `tried` and decompression fields. The downloaded file is an
analysis input.
