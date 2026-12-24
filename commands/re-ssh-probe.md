---
description: Check SSH connectivity and SFTP availability for a remote host
argument-hint: <ssh-host>
---

# re-ssh probe

Parse `$ARGUMENTS` as `<ssh-host>`: a `~/.ssh/config` alias, optionally `user@host`.

Call `ssh_probe` with `{ host }`. Report `ssh_ok` / `sftp_ok` and the structured
`error.code` + `error.message` when either is false.
