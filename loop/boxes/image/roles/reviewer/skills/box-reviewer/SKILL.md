---
name: box-reviewer
description: How to review from inside a loop box, read-only, where every connection goes through the loop's egress proxy. Use before reading a pull request or running checks.
---

# Reviewing in a loop box

- **Read-only:** don't edit, commit or push in the worktree. Read the pull request with
  `gh pr view <n> --json ...`, and the diff with `git diff` against its base.
- **Checks:** if you must build or test, do it in a copy under `$HOME`, never in the worktree.
- **Network:** every connection goes through the loop's egress proxy, which takes plain http to
  its routes alone; git, gh, npm and cargo are set up for them already. A `403` from
  `loop-proxy` means the route isn't the project's to reach, or the request wasn't to a route;
  say so in your review rather than work around it.
- **Your answer:** findings first, each with the file and line, what goes wrong and when.
