# Upstream Sync

V3 Studio keeps up with upstream T3 Code by bringing upstream's `main` into the fork once a week, through a PR that is
reviewed and passes Fork CI before it merges. Each week's sync is a ticket of its own. Upstream lands well over a
thousand commits a week and nobody can read them all, so the review is of the fork's side: how each conflict was
resolved, and what the checks and the report in [06_upstream-sync-privacy-review.md](06_upstream-sync-privacy-review.md)
find.

A sync is one commit of the fork's own. Git merges upstream locally, and only the result is pushed: none of upstream's
commits reach the fork. Their messages name upstream's PRs as `#n`, and GitHub links a `#n` the fork doesn't have to
upstream's PR, putting a "referenced this" event on its page. With upstream's history out of the fork, the upstream
commit the fork last took in is recorded in [`.github/upstream-commit`](../../.github/upstream-commit), and the next
sync merges from there.

## The weekly ticket

A Linear ticket in t3-lite repeats weekly and starts each sync. Its title and description:

```text
Sync upstream t3code into the fork
```

```markdown
Bring upstream t3code's latest `main` into V3 Studio as one commit of the fork's own, as
docs/operations/07_upstream-sync.md says: on a branch from `main`, with `node scripts/upstream-sync.ts`, resolving
each conflict so every removal stays removed, every opt-out stays set, apps/docs stays out and the fork keeps its
own identity. None of upstream's commits are pushed, and no `#` number goes in a commit message, the branch name,
the PR's title or description, or a comment.

Where upstream's new or changed text in docs/ and skills/ calls this app "T3 Code", "T3" or "t3-lite", the sync
writes "V3 Studio" (or "the app" where no name is needed), and `v3studio` for its command, keeping T3 Tools' services
(T3 Connect, T3 Chat, T3 Account), upstream's product where the text means it, and names that code reads, as
docs/operations/07_upstream-sync.md says under "Running a sync".

The PR description carries the script's report with every item answered (docs/operations/06_upstream-sync-privacy-review.md,
step 4) and says how each conflict was resolved. Whether a new connection stays is the owner's call, asked before
the PR merges. Done when the PR passes Fork CI, the Privacy job and Build's bundle scan among it, and squash-merges.
```

## Running a sync

1. Start a branch from the newest `origin/main`, with nothing else on it. Its name has no `#` number.
2. `node scripts/upstream-sync.ts merge` fetches upstream's `main` by its URL (no remote is added: worktrees share the
   main checkout's git config) and merges it into the working tree, from the commit in `.github/upstream-commit`,
   with `git merge-tree`. It leaves the conflicts staged as any merge does, drops [what the fork keeps out](#what-the-fork-keeps-out)
   again, and writes upstream's commit to `.github/upstream-commit`. It commits nothing, and the branch's history
   stays the fork's. Pass a commit to take that one instead. Keep the commit you took for the whole PR; a newer
   upstream is next week's.
3. Resolve each conflict (below), run `vp install` (upstream's lockfile changes) and the repo's checks, and commit
   with the message `merge` prints: `Sync upstream t3code main at <commit>`. `report` finds the sync commit by that
   subject, and the PR's squash merge keeps it. Never `git merge` upstream's commit itself: that brings its history
   in.
   Before committing, name the app in upstream's new and changed text in docs/ and skills/
   (`git diff <previous upstream> <upstream> -- docs skills` lists it), including text that merged without a
   conflict. Where it means this app, "T3 Code", "T3" alone and "t3-lite" become "V3 Studio", or "the app" where no
   name is needed, phrases the app's text renames read as it shows them ("V3 Studio server", "V3 Studio home"), and
   its command `t3` becomes `v3studio`. Keep T3 Tools' services (T3 Connect, T3 Chat, T3 Account, the relay),
   upstream's product where the text means it (running beside T3 Code, its builds and store apps, `npx t3`), and
   names that code reads (`T3CODE_*` variables, `t3_*` tools, `t3.json`, paths, and heading anchors the app links to,
   such as those in `T3_CONNECT_TROUBLESHOOTING_SECTIONS`). Text about upstream's hosted services says they're
   upstream's.
4. `node scripts/upstream-sync.ts report > report.md` prints the PR's report: the upstream range, each conflict,
   what the fork keeps out that came back, branch commits that are upstream's, merges, or have a `#` number in their
   message, any workflow that would start on its own, added lines that name upstream's app ids, URL scheme, home
   folder, Electron profile, service or app names, and then the privacy report. It runs the privacy checks and fails when they or any of
   its own checks fail. Answer each item as 06's step 4 says, and say how you resolved each conflict. A report
   longer than a PR description allows (65,536 characters) goes on in comments on the PR, not in a file in the
   repository: it names what the fork keeps out, so `report` would fail on its own output.
5. Fixes after review go in commits of their own on top of the sync commit, each with a message that has no `#`
   number. If `main` moves while the PR is open, rebase the branch onto it. The branch keeps no merges, so `report`
   fails on one, and a merge of upstream's can't slip in.
6. The PR squash-merges like any other. Its title becomes the commit's subject on `main`, so it starts with
   `Sync upstream t3code` and has no `#` number either; `.github/upstream-commit` carries the record to `main`.

## What the fork keeps out

Besides what the fork removed earlier, which [06](06_upstream-sync-privacy-review.md)'s checks guard, the owner chose
to leave out:

- upstream's docs site, `apps/docs`, which builds with blume, which brings in Vercel's analytics;
- its marketing site, `apps/marketing`, which brings in Astro's telemetry and names upstream's security address;
- its AUR packages, `packaging/aur`, with `.github/workflows/publish-aur.yml` and `scripts/aur-release.test.ts`, which
  install upstream's builds;
- the web app's app-link files, `apps/web/public/.well-known` (`apple-app-site-association.json` and
  `assetlinks.json`), which name upstream's Apple team and Android signing key.

`KEPT_OUT` in `scripts/lib/upstream-sync.ts` lists them. `merge` deletes them again from each sync, conflicted or not,
and lists any line that still names `@t3tools/docs`, `@t3tools/marketing`, `copy-docs.mjs`, `publish-aur.yml`,
`packaging/aur`, either app-link file or `public/.well-known`, or names the `apps/docs` or `apps/marketing` path from
the repository root (after `./`, any character a path can't hold, or pnpm's `-C`): take those out with the build steps, jobs or rewrites they're in (root
`package.json` scripts, Knip's, Vite's and the release smoke test's entries, the lockfile's importer, `release.yml`'s
`publish_aur` and marketing jobs, `apps/web/vercel.ts`'s rewrite). `report` fails while any of them is back.
`AGENTS.md`, the privacy audit and the privacy check's tests name `apps/marketing` only to describe it, so the check
skips them.

V3 Studio has no T3 Connect (GEN-33), so `KEPT_OUT` also lists T3 Tools' relay service, `infra/relay`, and the
workflows that deploy it (`deploy-relay.yml`, `relay-preview.yml`, `relay-preview-cleanup.yml`) or copy Connect's
settings into upstream's macOS preview builds (`desktop-macos-preview.yml`, `desktop-macos-preview-publish.yml`).
`merge` deletes them again too, and lists any line that names the `infra/relay` path from the repository root, the
relay's package (`t3code-relay`) or one of those workflows; `report` fails while any is back. Take each out with what
it's in: Knip's entry, the release smoke test's line, a `patchedDependencies` entry for a package only the relay uses
(pnpm fails the install on a patch nothing uses), and `release.yml`'s relay tracing steps (its desktop jobs pass
`relay_client_tracing: false`, as `release-build.yml`'s do). The privacy check guards the rest of Connect's removal;
see [06](06_upstream-sync-privacy-review.md).

The owner also left out upstream's second mobile app (GEN-54): `apps/mobile-nitro`, a trial of the app on Nitro UI,
with the workflow that uploads it to upstream's TestFlight and builds its release APK (`mobile-nitro-cd.yml`, which
starts on its own on pushes to `main`) and that workflow's App Store build-number script
(`.github/scripts/asc-next-build-number.mjs` and its test), which name upstream's App Store app.
V3 Studio's mobile app is `apps/mobile`. `merge` deletes them again, and lists any line that names the
`apps/mobile-nitro` path from the repository root, its package (`@t3tools/mobile-nitro`), the workflow, the script or a
Nitro package only that app uses (`nitro-ui-core`, `nitro-ui-renderer`, ..., `nitro-hermes`, `nitro-mmkv`,
`nitro-networking`); `report` fails while any is
back. Take each out with what it's in: the workspace's `apps/mobile-nitro/Modules/*` glob, the Nitro UI patches, their
`patchedDependencies`, `allowBuilds` and catalog entries, the `nitro` builds in `mobile-dev-client.yml`, CI's change
map and script tests, Knip's, Vite's, the release smoke test's and the i18n scripts' entries, the mobile catalog's
source globs (`apps/mobile/gt.config.json`), and `scripts/mobile-native-client.ts`'s `--app nitro`.

The owner also left out upstream's Alchemy state key (GEN-129), `infra/state-key`: an AWS stack, deployed by hand
into upstream's account, that holds the KMS key sealing the deploy state of upstream's relay and task cache, the
GitHub Actions OIDC provider and the relay's deploy roles. `merge` deletes it again, and lists any line that names the
`infra/state-key` path from the repository root or its package (`@t3tools/state-key`); `report` fails while either is
back. Take each out with what it's in: Knip's entry and the lockfile's importer.

## Resolving conflicts

Most conflicts are upstream changing what the fork removed, renamed or switched off. Resolve each so that:

- **Every removal stays removed,** and every opt-out stays set. When upstream changes code the fork deleted, keep it
  deleted, unless it's code the fork still needs under a new name. When upstream adds a new use of something removed
  (a feedback form, a telemetry call, a store link), take that use out too. `privacy-check.ts` names what came back.
- **The fork keeps its identity:** its app ids, home folder (`~/.v3studio`), Electron profile, URL schemes
  (`v3studio://`), CLI command and background-service names, the name V3 Studio that builds put in place of
  "T3 Code" (also Codex's originator and client name), its logo, and its unofficial-fork notice. These live in
  `packages/shared/src/brand.ts`; upstream's strings that say "T3 Code" stay as they are, since the build renames
  them.
- **Upstream's workflows start by hand only:** a workflow upstream adds or changes keeps `on: workflow_dispatch`
  (and `workflow_call` where it has it), or Fork CI's Workflows job fails. The fork's own `simulator-build.yml` also
  starts when a pull request is marked ready, and that job allows no other event.
- **What a pull request leaves out of Fork CI** is in `.github/scripts/fork-ci-jobs.cjs`, on top of upstream's
  `ci-changes.cjs`. When a sync has a job read files of another package or folder, name them there.
- **Translation catalogs** keep the fork's removals and take the keys upstream added, each once: where upstream's side
  of a conflict repeats keys the fork's catalog already has elsewhere, leave those out. `vp run i18n:check` says what
  doesn't match, though not a key that's there twice. **`pnpm-lock.yaml`:** take upstream's and rerun `vp install`, which writes the fork's changes back
  from the `package.json` files.
- **The fork's own table stays outside upstream's migrations:** the workflow store creates
  `workflow_step_requests` itself when it starts (GEN-84), since Effect's migrator only runs migrations numbered above
  the newest it applied. A sync never renumbers it, folds it into a numbered migration or moves upstream's numbering
  around it.
- **Upstream's new code** can use what the fork removed without conflicting: typecheck and the privacy check find
  it. A new app or package that only upstream's hosted services use (its sites, its docs) needs the same answer as
  any new dependency, and the owner decides whether it joins `KEPT_OUT`.

Say in the PR how you resolved each one. The report gives the command that shows each resolution against git's own
merge, conflict markers and all:

```sh
git diff "$(git merge-tree --write-tree --merge-base=<previous upstream> <sync commit>^ <upstream> | head -1)" <sync commit> -- <path>
```

Reviewers can also compare the fork's changes against upstream before the sync with after it:
`git diff <previous upstream> <sync commit>^` with `git diff <upstream> <sync commit>`. Both upstream commits are
fetched by URL; `git fetch https://github.com/pingdotgg/t3code.git <commit>` fetches one by its hash.

## Upstream's PRs in what the fork pushes

GitHub links `#n` in a commit message, PR title or description or comment to the fork's issue or PR with that
number, and when the fork has none (issues are off), to upstream's. Nothing the fork pushes or writes on GitHub
names upstream's PRs or issues, as `#n`, `owner/repo#n` or a link: not commit messages, branch names, PR titles and
descriptions, or comments. Upstream commit hashes are fine. The report quotes source lines and package names in code
spans, where GitHub links neither, breaks every `#` in it away from a digit after it, and fails when a commit on the
branch has a `#` number in its message.
