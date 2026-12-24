---
description: Fetch the shared-library dependencies of a cached binary
argument-hint: <ssh-host> <local-path> [max-depth] [skip-name...]
---

# re-ssh fetch-deps

Parse `$ARGUMENTS` as `<ssh-host> <local-path> [max-depth] [skip-name...]`.
`local-path` is the `local_path` returned by `ssh_fetch`; depth is 1–3.

Call `ssh_fetch_deps` with `{ host, local_path, max_depth?, skip? }`.
Report per-library `status`, `error_code`, `counts` and `truncated`. For a
`not_found` dependency, inspect `tried` and use `re-ssh-grep` / `re-ssh-fetch`
to locate it.
