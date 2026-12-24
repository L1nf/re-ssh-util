---
description: Search remote file contents for a literal string or regex
argument-hint: <ssh-host> <remote-dir> <pattern> [--regex] [max-depth]
---

# re-ssh grep

Parse `$ARGUMENTS` as
`<ssh-host> <remote-dir> <pattern> [--regex] [max-depth]`.
Matching is literal unless `--regex`; depth defaults to 3.

Call `ssh_grep` with `{ host, path, pattern, regex?, max_depth? }`. Binary files
are searched as text. Report matching files, `count` and `truncated`.
