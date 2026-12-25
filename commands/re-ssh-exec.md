---
description: Run a command on a remote host
argument-hint: <project-dir> <ssh-host> <command>
---

# re-ssh exec

Parse `$ARGUMENTS` as `<project-dir> <ssh-host> <command>`. `project-dir` is
the absolute local project path; the audit log is appended to its
`.re-ssh-util/audit.jsonl`.

Call `ssh_exec` with `{ project_dir, host, command }`. The command runs through
the remote login shell on POSIX and as PowerShell on Windows; add `cwd` to
start in a remote directory and `timeout_s` for long-running commands.

Report `exit_code`, `stdout`, `stderr`, `timed_out` and `duration_ms`. A
non-zero exit is the remote command's result; `stdout_truncated` means the
output exceeded `max_output_bytes` — re-run with a narrower command or a larger
cap.
