---
name: box-builder
description: How to build, test and push from inside a loop box, where every connection goes through the loop's egress proxy. Use before installing dependencies, fetching anything, or pushing.
---

# Building in a loop box

- **Network:** the proxy variables point at the box's relay, and the proxy takes plain http to
  its routes alone, `http://<route>.loop.internal`, and makes each connection to the real host
  itself. git, gh, npm and cargo are set up for them already: GitHub is `github.localhost` to
  git and gh, npm's registry and crates.io are their routes. An `https://` request through the
  proxy (curl, a download in a build script) is refused. Don't unset the proxy variables or
  change the tools' registry settings.
- **Refusals:** a `403` from `loop-proxy` names why: the route isn't on the project's allowlist,
  or the request wasn't to a route. Report it; don't work around it.
- **The model:** reached by its route too, with the credential added outside the box. The
  `*_API_KEY` values in the box are placeholders.
- **git:** `git push origin HEAD:<your branch>` goes through the proxy, which adds the session's
  GitHub token outside the box and renews it while the box lasts. Run git at the worktree's root.
- **Time:** the box and its access end with its time limit, or sooner if the step ends or a
  renewal is refused; commit and push your work as you go.
- **Screens:** when your brief names the project's screens and your change touches one, take
  pictures of each screen it touches and send them, as the box-browser skill says. The run asks
  the owner before it merges a screen change no one who can read images has seen.
