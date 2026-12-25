---
description: Checksum remote files without downloading them
argument-hint: <ssh-host> <remote-path...> [--sha1|--sha512|--md5]
---

# re-ssh hash

Parse `$ARGUMENTS` as `<ssh-host> <remote-path...>`; an algorithm flag maps to
`algorithm`, default `sha256`.

Call `ssh_hash` with `{ host, paths, algorithm }`. Report per-file `hash`,
`size` and `status`; compare against local files with `sha256sum` to decide
whether a fetch is needed.
