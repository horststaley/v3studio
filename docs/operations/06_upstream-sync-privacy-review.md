# Upstream Sync: Privacy Review

V3 Studio removed upstream T3 Code's telemetry and the connections nobody asked it to make, and pointed its
update paths at the fork's own releases. [docs/privacy/outbound-connections.md](../privacy/outbound-connections.md)
records each connection by id (T1, O5, …) and what was done about it. Every sync of upstream's changes can bring
those back, or add new ones. This is what whoever brings upstream's changes in runs and reads before the sync PR
merges.

## What the checks do

`vp run privacy:check` (or `node scripts/privacy-check.ts`, which needs no install) fails when:

- **Something removed comes back:** a host, SDK, package, code path or setting the audit says was removed, or a
  switch dropped from one of the opt-out tables (`apps/server/src/cliTelemetryOptOuts.ts`,
  `apps/server/src/cliUpdateCheckOptOuts.ts`, `PROVIDER_UPDATE_CHECK_OPT_OUTS`). Each failure names its audit id.
- **A privacy default is turned back on:** the ones GEN-13 set wait for the user. Remote Markdown images
  stay behind the remote image gate on web, desktop and mobile (O2); agent HTML pages load only inline content
  and the server's own files until the viewer presses Load remote content, and the server's render loads
  remote content only with its setting on (O7); the headless browser downloads only when the user asks, and
  the desktop preview refuses location requests without a prompt (C9); Publish agent activity starts off in
  T3 Connect onboarding, and Android's Firebase auto-init stays off (C3). GEN-36's are guarded the same way:
  the desktop app's automatic update checks (U1) and the provider update checks (U3) start off, and GEN-37's
  Check agents now looks agent versions up only from its button's press (U3). These guards read a folder rather
  than a file where they can, so the code may move within it.
- **T3 Connect can be turned on again (C1, C2):** GEN-33 removed it from what V3 Studio runs, and the checks
  fail when a change undoes any part of that: the server's relay URL and CLI sign-in settings stop failing, or
  something else reads `T3CODE_RELAY_URL` or a Clerk variable; `scripts/lib/public-config.ts` stops dropping
  those settings from what builds get and from its own environment; `.env.example` holds one again; the
  running server's policy stops saying no to Connect (`connectRemoved`); the agent activity publisher, the
  held-webhook waker, the relay delivery proof, the scheduled tasks' webhook origin or the tunnel reachability
  check can read a stored link again (`secretsWithoutConnect.ts`); the relay client runs `cloudflared` for its
  version again; the
  CLI gets a `connect` command;
  `infra/relay` or one of its workflows comes back; or the desktop app's pages allow Clerk's or Turnstile's
  scripts again. The bundle scan fails on the relay's or Clerk's host, Turnstile's, or upstream's Clerk key
  in a built bundle. Upstream changes to T3 Connect's own code, which stays in the source unused, need no
  action unless one of these fails.
- **T3 Connect's surface, Clerk or Firebase Messaging comes back (C1, C2, C3, C17):** GEN-33 also hid what
  users saw of Connect and left out the SDKs only it used, and the checks fail when a change shows the guest
  links row, the hosted MCP wizard's openers, a relay scope in the permission lists, `t3 up --connect`, `t3
  auth connect-device` or the admin templates' Connect control again, or a webhook note points to Connect.
  They also fail when an app's runtime dependencies name a Clerk package, when a build stops resolving Clerk
  (or, on Android, `expo-notifications`) to its stand-in, when Clerk's native components,
  `expo-notifications` or the agent notifications module come back into Android autolinking (Clerk's
  components into iOS's too), when the app config brings back Clerk's plugin, its domains, a Google services
  file or the Agent Activity widget, or when packaging stages Clerk's passkey binaries. The desktop preload
  check fails on Clerk's bridge, and the APK build fails when `firebase-messaging` or a Firebase Messaging
  service is back. An upstream change that imports a Clerk export the stand-in lacks needs it added there (`clerkRemoved.tsx`,
  `clerkRemoved.ts`): the web and desktop builds fail on it, while on mobile it is `undefined`, which only
  Connect's unreachable code would call.
- **Shipped source names a new host:** every host the apps', packages' and install scripts' source names, in an
  absolute URL or as a quoted host name such as `"region1.v2.argotunnel.com"` or IP address (local-network
  addresses aside), is listed in
  [docs/privacy/outbound-hosts.json](../privacy/outbound-hosts.json), with the audit entries that cover the app's
  connections to it, or why the app never connects to it (a link the user opens, a namespace, a placeholder, a
  host the code only compares against). A host the source stops naming must leave the list too.

Fork CI runs it as the **Privacy** job on every PR. Its **Build** job also scans the built web, desktop and server
bundles for removed hosts that only a dependency would bring in. That scan runs locally too, after a build:
`node scripts/privacy-check.ts --bundles apps/web/dist apps/desktop/dist-electron apps/server/dist`.
Its **Connections** job runs the built server, web client and desktop app with no sign-in, and fails on a host
their processes, or the CLIs they start, look up or connect to that the inventory doesn't list as contacted
(`scripts/runtime-connection-check.ts`, Fork CI only). A host that only such a CLI reaches, which no source names,
is listed with `reachedBy` naming the program first, then the shipped file that starts it, and, in backticks, the line
of that file that launches it, verbatim; the check fails once that file no longer has that line.

## Syncing

[07_upstream-sync.md](07_upstream-sync.md) is the whole sync: `node scripts/upstream-sync.ts merge` does step 1 and
`node scripts/upstream-sync.ts report` step 2.

1. Bring upstream's changes in as one commit of the fork's own, on a branch from `main`, and squash-merge the
   sync PR like any other. None of upstream's commits reach the fork, so `.github/upstream-commit` records which
   upstream commit the fork has, and the next sync merges from it: it brings in only what's new since, and its
   conflicts are only with that. Without the record, the next sync would merge upstream's whole history again and
   meet every conflict the last one resolved.
2. Run the checks, and the review report against the `main` commit the branch started from:

   ```sh
   node scripts/upstream-sync.ts report > report.md
   ```

   It prints the sync's own sections (conflicts, what the fork keeps out, the branch's commits, workflows, upstream's
   identity) and then the privacy report, which `node scripts/privacy-check.ts --since "$(git merge-base HEAD
   origin/main)"` prints alone, as Markdown, ready for the PR description. The report lists what the sync adds: new hosts with where each is named, added lines in shipped source that
   open a connection or mention telemetry, analytics, metrics, crash reports or identifiers, environment
   variables newly read, new and removed packages, packages newly allowed to run install scripts, and changes to
   the checks themselves.

3. **For each failure,** take out again what came back, as the fork's earlier change did. If upstream moved or
   renamed what a check looks for and the removed behavior is still gone, update the check and its case in
   `scripts/lib/privacy-check.test.ts` in the sync PR, and say why in its description. Some checks count: the
   files that may name upstream's hosted app, by its constant or its address (`HOSTED_APP_URL_USES`,
   `HOSTED_APP_LITERAL_USES`), and `webPreferences` in the preview browser's files, fail on one more mention.
   Raise a count only once the new mention sends nothing to upstream, or makes no session with its
   spellchecker on, and say which in the description. The web and mobile apps' calls to the remote image
   gate (`WEB_IMAGE_GATE_USE_COUNT`, `MOBILE_IMAGE_GATE_USE_COUNT`), and the places the mobile app hands the
   gate's answer on to a helper (`MOBILE_IMAGE_GATE_HANDOFF_COUNT`), fail on one fewer: lower a count only once
   no view that showed remote images lost its gate. A view the sync adds needs its own call, which no count
   catches; the report's new lines are where to look for one.
4. **For each item in the report,** say in the sync PR's description, on its line, one of:
   - **removed:** it sent data nobody asked for; the sync takes it out, with a check (below);
   - **kept, `<audit id>`:** the user asks for it, or it's needed; the audit entry describes it (add an entry, or
     extend one, for a new connection; the owner decides whether a new one stays);
   - **not contacted:** why the app never connects (a link the user opens, a comparison, a namespace).

   For a new host, also list it in `outbound-hosts.json` with the same answer. For a new package, read what it
   does by itself: usage or error reporting, update checks, remote fonts, scripts or config. For a CLI or agent
   V3 Studio newly starts, find its telemetry and update-check switches; set them as an environment variable or a
   flag, only where the user set none, and never by writing to the user's own config, then add them to the
   matching opt-out table with a test, and name the release where a switch is read from the CLI's code rather
   than its docs.

5. Paste the report, with your answers, into the sync PR's description. The Privacy job must pass, and so must
   the bundle scan in Build and the Connections job.

The report can't see a host built at run time, a quoted host name (one without `https://`) under a top-level
domain the check doesn't list, what a dependency or a CLI sends by itself, or native code it
doesn't recognize as a network call. The new-call and new-package sections are where to look for those. The
native modules' and crates' own manifests (`*.gradle`, `*.podspec`, `Podfile`, `Package.swift`, `Cargo.toml`)
aren't in pnpm's lockfile: the report lists each line a sync adds to them, under Dependencies, and the check only
knows the common analytics and crash-reporting SDKs there. A patch to a dependency (`patches/*.patch`, applied
through `patchedDependencies`) changes what that dependency does, and the check doesn't read it: under
Dependencies, the report lists each new or changed `patchedDependencies` entry, each line a patch newly adds
that connects, mentions telemetry or names a host, and how many other lines each patch adds. Read those patches.

## Adding a check

When the fork removes or switches off another connection, add a guard to `GUARDS` in
`scripts/lib/privacy-check.ts` naming its audit id, and a case in `scripts/lib/privacy-check.test.ts` that brings
the connection back and sees the guard fail. A host that only a dependency carries goes in `BUNDLE_DENYLIST`.
