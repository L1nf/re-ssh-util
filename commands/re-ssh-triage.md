---
description: Triage a remote binary: probe, stat, fetch, dependency closure and symbols
argument-hint: <project-dir> <ssh-host> <remote-path> [analysis-objective]
---

# re-ssh triage

Parse `$ARGUMENTS` as `<project-dir> <ssh-host> <remote-path> [analysis-objective]`.
Every write step below passes `project_dir`.

1. `ssh_probe` — report the structured error.
2. `ssh_stat` — confirm the path exists and is a file; use `re-ssh-find` if unknown.
3. `ssh_fetch` — record `local_path`, `sha256`, `size` and `cache_hit`.
4. `ssh_fetch_deps` with `max_depth: 2` — report the closure and missing entries.
5. For unresolved imports, `ssh_resolve_symbol`.
6. Summarize provenance and remaining gaps.

Downloaded binaries are analysis inputs.
