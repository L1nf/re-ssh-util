---
description: Resolve imported symbols against dependency exports
argument-hint: <project-dir> <ssh-host> <local-path> <symbol...>
---

# re-ssh resolve

Parse `$ARGUMENTS` as `<project-dir> <ssh-host> <local-path> <symbol...>` (1–32 symbols).
`local-path` is the cached binary returned by `ssh_fetch`.

Call `ssh_resolve_symbol` with `{ project_dir, host, local_path, symbols }`. For each symbol
report `resolved`, `library`, `library_local_path`, `address`, `address_kind`,
`version` and `size`. For unresolved symbols, inspect `searched` / `tried` to
extend the search.
