---
description: Download a remote file into the local artifact cache
argument-hint: <ssh-host> <remote-path> [candidate-path...]
---

# re-ssh fetch

Parse `$ARGUMENTS` as `<ssh-host> <remote-path> [candidate-path...]`.

- One path → call `ssh_fetch` with `{ host, path }`.
- Several paths → `{ host, candidates: [...] }`; the first existing candidate wins.

Report `local_path`, `sha256`, `size`, `cache_hit`, `resolved_via`, `tried` and
decompression fields. The downloaded file is an analysis input.
