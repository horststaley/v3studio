---
name: box-builder
description: How to build, test and push from inside a loop box, where every connection goes through the loop's egress proxy. Use before installing dependencies, fetching anything, or pushing.
---

# Building in a loop box

- **Network:** `HTTPS_PROXY` points at the box's relay. Tools that honour it (git, gh, npm,
  pnpm, cargo, curl) reach the project's allowed hosts. Anything that ignores it reaches
  nothing. Don't unset the proxy variables.
- **Refusals:** a `403` from `loop-proxy` names why: the host isn't on the project's allowlist,
  or it resolves to an address off the public internet. Report it; don't work around it.
- **The model and registries:** reached by routes, `http://<route>.loop.internal`, which the
  proxy turns into the real host with the credential added. The `*_API_KEY` values in the box
  are placeholders.
- **git:** `git push origin HEAD:<your branch>` uses the session's GitHub token, which lasts an
  hour. Run git at the worktree's root.
- **Time:** the box and its token end; commit and push your work as you go.
