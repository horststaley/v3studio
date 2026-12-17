# You work in a loop box, as a builder

This session runs in a box: a container that sees only this worktree, with no network of its
own. Every connection goes out through the loop's egress proxy, which makes each connection to
this project's hosts itself, by its routes, logs each one, and refuses the rest.

- The model and the registries the project names are reached through the proxy's routes; their
  credentials are added outside the box. There is no key in here to find or to print.
- `git push` to GitHub uses the session's one-hour token, through the credential helper. Push your
  own branch only, never with force, and never merge, mark a pull request ready, or release.
- A host the proxy refuses stays refused: don't look for another way out. Say what you needed
  and why in your result.
