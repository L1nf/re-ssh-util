---
description: Find remote files by name under a directory
argument-hint: <ssh-host> <remote-dir> [pattern] [max-depth]
---

# re-ssh find

Parse `$ARGUMENTS` as `<ssh-host> <remote-dir> [pattern] [max-depth]`.
The pattern is a `find -name` glob; depth defaults to 3.

Call `ssh_find` with `{ host, path, pattern?, max_depth? }`. Report `matches`,
`count` and `truncated`; when truncated, narrow the pattern or depth.
