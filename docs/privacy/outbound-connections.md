# Outbound connections audit

What v3studio sends to third parties, when, and where to. This audit describes `main` at
commit `71f2b6a06f036abc794cb0bc51529a3f382a80c1`. Every `path:line` below refers to `main` at
commit `76d237d152fa9cfb4afb255f59b8ac1fb784e53f`, except those to code removed since the audit,
which still refer to `71f2b6a06f036abc794cb0bc51529a3f382a80c1`, where the audit found it.
Later changes wrote some entries and line numbers anew, from newer code. Where a line doesn't hold
the code its entry names, look for that code by its name.
The audit itself changes no code. Telemetry is removed under GEN-4
([#2](https://github.com/horststaley/v3studio/pull/2) removed T1 to T7; each T entry ends with
what it changed), other risky calls under GEN-1, and GEN-3 adds checks that keep them out, which
GEN-22 extends to the defaults GEN-13 set (O2, O7, C9, C3), and GEN-36 to the two automatic update checks it
turned off (U1, U3):
`vp run privacy:check` (`scripts/privacy-check.ts`), with every host shipped source names (other than local-network addresses) listed in
`docs/privacy/outbound-hosts.json`, and the review for upstream syncs in
`docs/operations/06_upstream-sync-privacy-review.md`.

## Summary

### What leaves the app by default

With no setting changed and no account signed in:

- **Product analytics** go from every server (CLI, background service, the desktop app's
  backend) to `ingest.t3.codes` ([T1](#t1-server-product-analytics)). The host and its key are
  hard-coded defaults, so a build of this fork reports to upstream's ingest too. #2 removed them.
- **The desktop app checks for updates** 15 seconds after it starts and every 4 hours, against
  the GitHub releases of the repository it was built from ([U1](#u1-desktop-auto-update)). An
  upstream sync shortened the interval to an hour; GEN-36 turned the automatic check off by default,
  so the app asks only on request: Check for Updates, the could-not-start window's Check for a newer
  version, an update track switch, or a paired client's update.
- **The model manifest** is fetched from upstream's GitHub repository, hourly at most once a fetch
  succeeds (a failed or older response is retried after 5 minutes), whenever provider status checks
  run, whether or not any provider CLI is installed, at most every 5 minutes while the user opens
  the model picker, and at once after a provider update or a provider refresh the user starts
  ([U2](#u2-model-manifest)). #7 removed the fetch: the app uses the bundled manifest.
- **Provider version checks** look up each installed, enabled provider CLI's latest version on npm
  and the vendors' release endpoints, or through the package manager that installed it, and
  Antigravity's or a managed Codex install's release when its settings are open, installed or not
  ([U3](#u3-provider-version-checks)). GEN-36 turned them off by default: with the setting
  unchanged, the server looks no version up, and the clients, which offer Update now only for a
  provider found behind, offer no provider update until the user turns the setting on or asks. GEN-37
  adds that request, Check agents now, in Settings → Providers and the mobile app's environment
  settings, which asks once, like U4 and U5.
- **Provider status checks** start each installed, enabled provider's CLI or SDK at server start,
  and every 5 minutes while a client is in the foreground ([C4](#c4-model-providers)); what that
  process then sends is the vendor's, except where V3 Studio reads the catalog or limits itself: Cursor's
  with the user's API key, and the model list of a Codex instance signed in with ChatGPT through
  V3 Studio.
- **The server runs `git fetch`** against each open project's upstream remote every 30 seconds,
  and asks the forge for its current branch's pull request with whatever forge credentials it
  holds ([C7](#c7-source-control-and-issue-trackers)).
- **Where the environment already holds forge credentials** (for example `GH_TOKEN`,
  `GITHUB_TOKEN`, or a `gh` or `glab` login), with no sign-in in the app: the background pull
  request lookups for open projects and threads and the forge discovery probes clients run when
  a thread opens ([C7](#c7-source-control-and-issue-trackers)), and the check whether the user
  starred upstream's repository ([O6](#o6-github-star-check)), which #5 removed.
- **The forge CLIs installed on the machine are started by the server**, login or not: each
  forge discovery run starts `gh`, `glab`, `az` and the other forge CLIs' version and sign-in
  commands, the GitHub driver runs `gh config get` at server start, and the GitLab and Azure DevOps
  drivers run `glab` and `az` for a project's pull requests, in the background too
  ([C7](#c7-source-control-and-issue-trackers)). Their own telemetry has been checked, and where
  they have a switch the server sets it ([Telemetry](#telemetry-removed-under-gen-4),
  `docs/user/telemetry.md`), and so have their update checks
  ([U3](#u3-provider-version-checks)); anything else they send by themselves is outside this audit
  (see Limits).
- **The mobile app checks Expo's update service** for an over-the-air update on every launch
  and on each return after 15 minutes away, and installs what it finds
  ([U6](#u6-mobile-over-the-air-updates)). #7 removed over-the-air updates.
- **The hostname of public links in Markdown the web client renders** (chat, Markdown file
  previews, PR and issue bodies; known forge hosts and pull request autolinks excepted) goes to
  Google's favicon service
  ([O5](#o5-google-favicon-service); #5 removed it), and the clients load favicons and Markdown
  images straight from the sites that serve them
  ([O2](#o2-favicons-and-remote-images)). #10 holds them back in the web and desktop
  clients, and #12 in the mobile app, until the user loads them.
- **HTML pages an agent renders** load the remote scripts, styles, fonts and images they name, from
  the server and from each client that shows them ([O7](#o7-agent-rendered-html-pages)); the first
  `html_preview` or server preview downloads Chrome for Testing from `storage.googleapis.com` with no
  prompt ([C9](#c9-preview-browser)); and MCP apps load from the origins their MCP server declares
  ([O8](#o8-mcp-app-frames)). #10 blocks a page's remote content in the server's render and in
  every client until the user allows it (the mobile app's button came with #12), and
  downloads Chrome for Testing only when the user asks.
- **In builds that carry T3 Connect's relay URL and Clerk key** (upstream's release builds, and
  source builds made with `.env.example` copied to `.env`): the desktop app, the mobile app and
  the hosted web app load Clerk from `clerk.t3.codes` at startup, before anyone signs in
  ([C2](#c2-clerk-loaded-at-startup)); #5 defers it, outside the hosted web app, to the first T3
  Connect sign-in. The mobile app's performance metrics and crash reports
  need only the relay URL ([T6](#t6-mobile-performance-metrics-and-crash-reports)); #2 removed
  them. Since GEN-33, no build of V3 Studio carries the relay URL or a Clerk key
  ([C1](#c1-t3-connect)).
- **In builds that also carry the tracing tokens** (upstream's release builds inject them;
  `.env.example` has none): T3 Connect operations are traced to the relay operator's trace
  collector ([T4](#t4-t3-connect-relay-tracing)), and the mobile app sends connection traces
  ([T5](#t5-mobile-connection-traces)). #2 removed both.
- **In Android builds with a Google services file**, Firebase's auto-init may register an FCM token
  with Google at app start, before any sign-in or link (Firebase SDK behaviour, not observed here;
  [C3](#c3-agent-activity-publishing-and-push-notifications)). #12 turns auto-init off, so
  the app asks for a token only once it registers for notifications after a T3 Connect sign-in,
  which GEN-33 leaves no way to make. Since GEN-33 (#36), the Android app carries no Firebase
  Messaging and reads no Google services file.
- **Android's WebView checks the pages it opens with Google Safe Browsing**, sending short hash
  prefixes of a URL when one matches the device's local list
  ([O11](#o11-android-webview-safe-browsing)). Kept: it warns of phishing and malware pages.
- **On Windows and Linux, the desktop app's spellchecker** fetched dictionaries from Google
  ([O4](#o4-spellchecker-dictionaries-on-windows-and-linux)). #5 and #14 turned it off; GEN-39
  brought it back with dictionaries the app ships, so it fetches none.

### Telemetry (removed under GEN-4)

[#2](https://github.com/horststaley/v3studio/pull/2) removed all seven; the end of each entry
says what it removed.

- [T1](#t1-server-product-analytics) server product analytics, with the events in its table.
- [T2](#t2-client-owner-and-device-ids) client owner and device IDs that clients hand the
  server for T1.
- [T3](#t3-agent-feedback-reports) agent feedback reports (off by default).
- [T4](#t4-t3-connect-relay-tracing) T3 Connect relay tracing (server, CLI, web, desktop).
- [T5](#t5-mobile-connection-traces) mobile connection traces.
- [T6](#t6-mobile-performance-metrics-and-crash-reports) mobile performance metrics and crash
  reports.
- [T7](#t7-clerk-sdk-telemetry) Clerk SDK telemetry (development Clerk instances only).

Removing T1–T7 does not touch reporting that dependencies carry themselves. GEN-14 (#15) checked
each case below in the tool's current release. Confirmed in source: `cloudflared`'s Sentry crash
reports while a T3 Connect tunnel runs ([C1](#c1-t3-connect); GEN-33 removed the tunnel), and the bundled Cursor SDK's
analytics, loaded only for a Cursor provider, which #17 patches out; its Statsig client contacts no
Statsig server (see Limits). Google's ML Kit logs usage during Android voice input
([C8](#c8-speech)) and in the Android pairing QR scanner (see Limits), by Google's documentation,
with no switch; since GEN-35 the app's build leaves it no backend to upload through (C8). What the
package managers
the server starts send by themselves was not audited. The forge CLIs' own telemetry was checked; the
paragraph below says what was found, and anything else they send by themselves was not audited.

Where a tool it checked has a switch, #2 turns its reporting off. At start the server sets
`AZURE_CORE_COLLECT_TELEMETRY=no`, `GLAB_SEND_TELEMETRY=0`, `GH_TELEMETRY=0`,
`HOMEBREW_NO_ANALYTICS=1`, `SRC_NO_TELEMETRY=1`, and Claude Code's `DISABLE_TELEMETRY=1` and
`DISABLE_ERROR_REPORTING=1`, each only when it is unset, so every command it starts, its terminals
and its agent shells inherit them (`apps/server/src/cliTelemetryOptOuts.ts`; the two `src auth`
commands always get `SRC_NO_TELEMETRY=1`). It starts Codex, for provider sessions, text generation
and `v3studio triage --agent codex`, with `-c analytics.enabled=false`, unless the user's Codex
`config.toml` or launch arguments set `analytics` (`apps/server/src/provider/codexLaunchArgs.ts`).
Kiro gets `KIRO_DISABLE_TELEMETRY=1` the same way (#15): its docs name only a saved setting, and
Kiro CLI 3.8.2's binary names the variable beside `Q_DISABLE_TELEMETRY`, which the Amazon Q Developer
CLI it grew from reads as off when set. GitHub Copilot (GEN-238) gets `COPILOT_TELEMETRY_DISABLED=true`,
which its SDK's README names for the whole process. `cloudflared`, Antigravity, and the fx, Muse and ACP
registry agents have no switch the server can set; `docs/user/telemetry.md` lists them with what
the user can do and the release each was checked at. The Cursor SDK has none either, so #17 drops
its analytics events in the patch the SDK is installed with (see Limits). Of the
other forge CLIs, Cursor's `origin` gets `ORIGIN_NO_TELEMETRY=1` and Graphite's `gt`, which forge
discovery starts when it's the `gt` on the PATH, gets `GRAPHITE_DISABLE_TELEMETRY=1`, set the same
way. `fj` and the Gitea CLI's `gt` send no usage data, and `cafe` sends it only when the user sets
`CAFE_TELEMETRY=1`; `docs/user/telemetry.md` names the release each was checked at.

### User-requested (keep)

Connections the user asked for: model providers they configured
([C4](#c4-model-providers)), source control and issue trackers they signed in to
([C7](#c7-source-control-and-issue-trackers)),
OTLP export to their own collector ([C13](#c13-otlp-export-to-a-users-collector)), event
webhooks for outside MCP clients they authorized ([C16](#c16-mcp-event-webhooks)), and the
downloads and lookups behind features they use (C5 to C12, C14, C15, C18 to C22). T3 Connect
([C1](#c1-t3-connect)), its agent activity publishing
([C3](#c3-agent-activity-publishing-and-push-notifications)) and its webhook forwarding
([C17](#c17-scheduled-task-webhooks-through-the-relay)) were here too, until GEN-33 removed T3
Connect; webhook tasks and workflow hooks still work at the environment's own address. Two update
checks are kept too, off by default since GEN-36 with a switch each: the desktop app's, against the
fork's own releases ([U1](#u1-desktop-auto-update)), and the provider CLI version checks
([U3](#u3-provider-version-checks)).

### Meaningful risks

1. **Analytics are on by default with no in-app switch, and a fork still reports to upstream.**
   Opting out takes `T3CODE_TELEMETRY_ENABLED=false`, `DO_NOT_TRACK=1` or a managed policy.
   Events carry a persistent install ID and, through `install.owner_observed`, unsalted SHA-256
   hashes of the user's T3 Connect account ID and of each client device's random ID. The
   receiver can link a person's installs and devices, and can match the Connect hash to the
   account it hashes ([T1](#t1-server-product-analytics), [T2](#t2-client-owner-and-device-ids)).
   #2 removed the analytics and the IDs.
2. **Upstream controls content the fork's app trusts.** The model manifest comes from
   upstream's `main` branch; through it upstream can block provider sessions, refuse provider
   updates and pick the provider CLI version the app installs ([U2](#u2-model-manifest)).
   `v3studio triage` tells an agent with shell access to fetch a newer playbook from upstream's `main`
   and follow it in place of the bundled one, and to file issues on upstream's repository
   ([O3](#o3-triage-playbook-and-issue-filing)). Pairing links open upstream's hosted app, whose
   code reads the environment's pairing credential from the link and pairs with it, and prompt
   links carry the prompt text to upstream's site ([O1](#o1-hosted-web-app-links)). #7 uses the
   bundled manifest and playbook, files no issues, and points pairing, prompt and thread links at
   the environment's own origin.
3. **Update paths pointed at upstream's releases.** `v3studio update`, `v3studio up`, `v3studio service install`, server
   updates started from a client on a background-service server (a desktop-served one updates
   through its own feed, [U1](#u1-desktop-auto-update)), the release lookups in Settings and the
   mobile app, the mobile app's over-the-air updates, the runtime the desktop app installs on an SSH
   host, and the `t3` npm launcher and install scripts all resolved upstream's builds, so following
   them would have replaced the fork's code with upstream's ([I1](#i1-installing-the-t3-cli),
   [U4](#u4-v3studio-cli-release-lookups-and-v3studio-update), [U5](#u5-mobile-environment-update-check),
   [U6](#u6-mobile-over-the-air-updates), [U7](#u7-ssh-host-runtime-download)). #7 points them
   at the fork's own releases, drops the npm lookups and removes over-the-air updates. The fork
   publishes its releases from its own repository with `fork-release.yml`
   (`docs/operations/03_release.md`).

Lower risks worth knowing: Clerk loads at startup in Connect-enabled builds before anyone signs in
([C2](#c2-clerk-loaded-at-startup); #5 defers it to the first T3 Connect sign-in); with agent
activity publishing on (turned on when linking from the mobile app or with the CLI's
`connect link --publish-only`; #10 turns it off when linking from the web or desktop app), project and thread titles and agent status go to the relay, and on to Apple or Google for registered phones
([C3](#c3-agent-activity-publishing-and-push-notifications)); both went with T3 Connect under
GEN-33 ([C1](#c1-t3-connect)); Google learns the hostnames of links
in rendered Markdown (chat, file previews, PR and issue bodies) ([O5](#o5-google-favicon-service);
removed by #5); the clients load favicons and Markdown images straight from third-party sites
([O2](#o2-favicons-and-remote-images); held back until the user loads them in the web and desktop
clients since #10, and in the mobile app since #12); whenever the server holds GitHub credentials (a sign-in,
`GH_TOKEN`, `GITHUB_TOKEN` or the `gh` login), the app asks GitHub whether the user starred
upstream's repository ([O6](#o6-github-star-check); removed by #5), and the server looks up each
open project's and each thread's pull request in the background and probes each forge's sign-in when
a client opens a thread or the source control views ([C7](#c7-source-control-and-issue-trackers));
that discovery and the drivers also start whichever forge CLIs are installed (C7); provider status
checks run in the background on whatever sign-in each installed CLI holds
([C4](#c4-model-providers)); on Windows and Linux the desktop app's spellchecker fetched
dictionaries from Google ([O4](#o4-spellchecker-dictionaries-on-windows-and-linux); turned off by
#5 and #14, and back since GEN-39 with dictionaries the app ships).

No exploitable security vulnerability turned up.

## Entries

Each entry gives: component; code; destination; trigger (and whether it is on by default); data
sent; the user's control; category; risk; recommendation.

Categories: telemetry, crash or error reporting, update check, user-requested service,
install-time, other. Every HTTP request also reveals the user's IP address and a user agent to
its destination; entries don't repeat that.

### Telemetry

#### T1. Server product analytics

- **Component:** server (`apps/server`): CLI, background service, the desktop app's backend.
- **Code:** `apps/server/src/telemetry/AnalyticsService.ts:70` (config: `T3CODE_TELEMETRY_KEY`
  defaults to a hard-coded `phc_…` ingest key, `T3CODE_TELEMETRY_HOST` to
  `https://ingest.t3.codes`), `:154` (enablement), `:242` (payload), `:275` (POST), `:408`
  (flush every 10 s), `:412` (flush on shutdown); identity in
  `apps/server/src/telemetry/Identify.ts:103` (random UUID in the state directory) and `:140`
  (SHA-256 of it); layer wired in `apps/server/src/server.ts:890`.
- **Destination:** `ingest.t3.codes` (`POST /batch/`), upstream's ingest, in a PostHog-style
  batch format (`api_key`, `batch`, `distinct_id`, `$process_person_profile`).
- **Trigger:** on by default. Events buffer in memory and flush every 10 seconds and at
  shutdown. Off when `T3CODE_TELEMETRY_ENABLED=false`, when `DO_NOT_TRACK` is true, when a
  managed policy denies `telemetry`, or (by default only) on a CI runner (`isCiEnvironment`,
  `packages/shared/src/otelEnvironment.ts:339`). The desktop app drops events until it has read
  the login shell's environment, so a shell-profile opt-out applies
  (`AnalyticsService.ts:154`).
- **Data sent:** on every event except `agent.feedback` (T3, which goes out alone with a per-event
  ID and only the version and channel, `apps/server/src/telemetry/AnalyticsService.ts:247`),
  `distinct_id` and `installId` (the hashed install ID), `platform`, `arch`, `serverOs`,
  `serverArch`, a WSL distro family, `t3CodeVersion`, `telemetryChannel`, `clientType`,
  `serverMode`, a UUID and a timestamp (`AnalyticsService.ts:242`). The events:

  | Event                                  | Code                                                                                           | When                                                                                | Properties                                                                                                                                          |
  | -------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `server.boot.heartbeat`                | `apps/server/src/serverRuntimeStartup.ts:174`                                                  | each server start (`:623`)                                                          | thread and project counts                                                                                                                           |
  | `install.owner_observed`               | `AnalyticsService.ts:400`, from `serverRuntimeStartup.ts:178` and `apps/server/src/ws.ts:4034` | once per owner per observer (server or client) per process                          | `ownerSource` (`connect` or `device`), `ownerId` (a SHA-256 hash, see T2), `observedBy`                                                             |
  | `client.thread.started`                | `ws.ts:2356`                                                                                   | a client starts a thread                                                            | client props (below), workspace strategy                                                                                                            |
  | `client.turn.requested`                | `ws.ts:1524`, `ws.ts:2364`                                                                     | each message the user sends                                                         | client props                                                                                                                                        |
  | `feature.used`                         | `ws.ts:1528`, `ws.ts:4049`, `apps/server/src/guest/GuestShareService.ts:390`, `:487`           | each tracked command or RPC (`apps/server/src/telemetry/FeatureUsage.ts:20`, `:56`) | feature name, an enum variant (such as the editor or git action), client surface                                                                    |
  | `provider.turn.completed`              | `apps/server/src/telemetry/ProviderUsageAnalytics.ts:417`                                      | each provider turn                                                                  | driver, catalog model slug (`custom:<driver>` for unknown models), token counts, status, duration (`:174`)                                          |
  | `provider.request.completed`           | `ProviderUsageAnalytics.ts:425`                                                                | each run settles                                                                    | the same, summed per request                                                                                                                        |
  | `mcp.tool.invoked`                     | `apps/server/src/mcp/McpHttpServer.ts:1240`                                                    | each failed MCP tool call, and each handoff tool call                               | tool name, caller and target provider and model, outcome, depth, duration, handoff settings (`apps/server/src/telemetry/ProviderDimensions.ts:240`) |
  | `mcp.delegated_task.finished`          | `apps/server/src/telemetry/DelegatedTaskAnalytics.ts:62`                                       | a delegated task finishes                                                           | status, caller and target provider and model, duration                                                                                              |
  | `chatgpt.auth.*`, `chatgpt.transfer.*` | `apps/server/src/provider/CodexChatGptAuth.ts:125`, `:148`                                     | ChatGPT sign-in through V3 Studio                                                   | flow, outcome, duration, failure stage, account counts                                                                                              |
  | `agent.feedback`                       | see T3                                                                                         |                                                                                     |                                                                                                                                                     |

  Client props come from the WebSocket URL (`ws.ts:860`): surface, app version, OS, device
  type, browser name, web deployment, connection method, and on mobile the OS major version and
  device model. The code keeps prompts, paths and free text out of these events by design
  (`docs/internals/08_product-analytics.md`); this audit found none in the properties above.

- **User's control:** environment variables `T3CODE_TELEMETRY_ENABLED`, `DO_NOT_TRACK`,
  `T3CODE_TELEMETRY_HOST`, `T3CODE_TELEMETRY_KEY`; a managed policy. No switch in Settings.
- **Category:** telemetry.
- **Risk:** meaningful. On by default, no in-app opt-out, upstream's ingest even in a fork's
  build, and a persistent install ID that `install.owner_observed` links to accounts and
  devices (T2).
- **Recommendation:** remove under GEN-4, together with its call sites and the layer. Removed by
  #2: the analytics service, its layer, events and call sites, and the install ID. Nothing goes to
  `ingest.t3.codes`, and `T3CODE_TELEMETRY_ENABLED`, `T3CODE_TELEMETRY_HOST` and
  `T3CODE_TELEMETRY_KEY` do nothing.

#### T2. Client owner and device IDs

- **Component:** `packages/client-runtime`, web, desktop renderer, mobile.
- **Code:** `packages/client-runtime/src/authorization/remote.ts:55` (hashes the Connect
  account ID and the device ID), `:65` (adds `clientOwner`, `clientDevice` and the client
  props of T1 to the connection URL); web device ID in localStorage
  `apps/web/src/connection/platform.ts:392`; mobile device ID
  `apps/mobile/src/persistence/mobile-storage.ts:12`, `:194`,
  `apps/mobile/src/connection/platform.ts:189`; the server reads them at
  `apps/server/src/ws.ts:860`, `:908`.
- **Destination:** the user's own environment server, which forwards them to `ingest.t3.codes`
  in T1. Nothing goes from the client to a third party directly.
- **Trigger:** each connection a client makes to an environment; on by default.
- **Data sent:** `hashTelemetryId` (unsalted SHA-256,
  `packages/shared/src/telemetryId.ts:9`) of the T3 Connect account ID when signed in, and of a
  random device ID kept for the life of the browser profile or app install; the client props.
- **User's control:** none on the client; T1's switches stop the forwarding.
- **Category:** telemetry.
- **Risk:** meaningful. Unsalted hashes of a stable account ID can be matched by whoever knows
  the account IDs (the Connect operator), and the device ID ties installs to devices.
- **Recommendation:** remove under GEN-4. Removed by #2: clients no longer create or read the
  device ID, and no longer add `clientOwner`, `clientDevice` or T1's client props to the connection
  URL; the server no longer reads them.

#### T3. Agent feedback reports

- **Component:** server.
- **Code:** `apps/server/src/feedback/FeedbackStore.ts:92` (mode rule), `:225` (`deliver`,
  recorded through T1 as `agent.feedback`); scrubbing in
  `apps/server/src/feedback/scrubFeedback.ts`; setting default `off` at
  `packages/contracts/src/settings.ts:1470`.
- **Destination:** `ingest.t3.codes`, through T1, each report alone and without the install ID.
- **Trigger:** off by default. In "When I ask" mode, a report the user approves; in "Auto", an
  agent's report.
- **Data sent:** kind, subject, provider and model, a tool failure code; for a report the user
  approved, the agent's expected, actual and workaround text and a text-free outline of the last
  turns (roles, message lengths, tool names, outcomes, durations,
  `apps/server/src/feedback/FeedbackTrace.ts:66`), and the scrubbed message text only when the user
  turns on "Include the conversation", which is off by default
  (`apps/server/src/feedback/FeedbackStore.ts:357`,
  `apps/web/src/components/chat/FeedbackRequestCard.tsx:90`,
  `apps/mobile/src/features/threads/FeedbackRequestCard.tsx:88`); unprompted reports carry no
  trace (`apps/server/src/feedback/FeedbackService.ts:155`).
- **User's control:** the agent feedback setting (Off, When I ask, Auto), plus T1's switches.
- **Category:** telemetry.
- **Risk:** low. Opt-in and scrubbed; conversation text leaves only when the user includes it in
  an approved report.
- **Recommendation:** remove under GEN-4. Removed by #2: the `t3_feedback` tool, the
  `v3studio feedback` command, the feedback store and its delivery, the feedback cards and the agent
  feedback setting. A saved setting and threads holding a past feedback card still load; the
  setting is ignored and the card isn't shown.

#### T4. T3 Connect relay tracing

- **Component:** server and CLI, web, desktop renderer.
- **Code:** `apps/server/src/cloud/relayTracing.ts:21` (gate), `:30` (layer), wired at
  `apps/server/src/server.ts:1457` and `apps/server/src/cli/connect.ts:551`; build-time URL,
  dataset and token `apps/server/src/cloud/publicConfig.ts:68`, `:86`, injected by
  `apps/server/vite.config.ts:162`; exporter `packages/shared/src/relayTracing.ts:166`; web
  `apps/web/src/lib/runtime.ts:25`, `apps/web/src/cloud/publicConfig.ts:73`, `:82`,
  `apps/web/vite.config.ts:40`; desktop gate `apps/desktop/src/ipc/methods/window.ts:103`.
- **Destination:** the OTLP traces URL baked in at build time (`T3CODE_RELAY_CLIENT_OTLP_*`,
  `VITE_RELAY_OTLP_*`): an Axiom dataset (the exporter sends `X-Axiom-Dataset`) belonging to
  the relay's operator. Upstream's release workflow reads it from the production relay's stack.
- **Trigger:** spans around T3 Connect operations (linking, the relay client, agent activity
  publishing, webhook forwarding, managed relay calls in clients). On by default in builds that
  carry the tracing config; such builds trace only while the user uses T3 Connect. Off with
  `T3CODE_TELEMETRY_ENABLED=false`, `DO_NOT_TRACK`, `T3CODE_OTEL_SDK_DISABLED`,
  `OTEL_SDK_DISABLED` (`packages/shared/src/otelEnvironment.ts:254`, `:349`), a managed policy,
  or on CI; the hosted web
  app traces unless its server says otherwise (`apps/web/src/cloud/publicConfig.ts:79`).
- **Data sent:** span names, timings and status; service name, version and a per-process
  instance ID; runtime attributes; client surface; span attributes, among them the environment
  ID (`environment.id`, `connection.environment.id`), the relay client ID and scopes, connection
  attempt and retry counts, and failure tags
  (`packages/client-runtime/src/connection/supervisor.ts:807`,
  `packages/client-runtime/src/connection/resolver.ts:271`,
  `packages/client-runtime/src/relay/managedRelay.ts:633`, `:759`). Error messages, stacks,
  request URLs and addresses, and span events are stripped
  (`packages/shared/src/relayTracing.ts:73`, `:113`, `:120`).
- **User's control:** the environment variables and managed policy above; a build without the
  config has none.
- **Category:** telemetry.
- **Risk:** low. Scrubbed of content, and only around Connect, but on by default with no in-app
  switch on desktop and web, and the stable environment ID ties traces together.
- **Recommendation:** remove under GEN-4. Removed by #2: the relay tracing in the server, CLI, web
  and desktop, the shared exporter, and the build-time config (`T3CODE_RELAY_CLIENT_OTLP_*`,
  `VITE_RELAY_OTLP_*`). Nothing goes to the relay operator's trace collector.

#### T5. Mobile connection traces

- **Component:** mobile.
- **Code:** `apps/mobile/src/features/observability/tracing.ts:26`, `:35`;
  `apps/mobile/src/features/observability/diagnosticsSetting.ts`;
  `apps/mobile/app.config.ts:509`; switch in
  `apps/mobile/src/features/observability/ConnectionTracesSwitch.tsx`.
- **Destination:** `T3CODE_MOBILE_OTLP_TRACES_URL` (alias `EXPO_PUBLIC_OTLP_TRACES_URL`; within one
  source the `T3CODE_MOBILE_*` name wins, and the process environment beats `.env.local`, which
  beats `.env`, `scripts/lib/public-config.ts:124`, `:33`, `:157`), default
  `https://api.axiom.co/v1/traces` (Axiom), with a dataset and token baked in at build time from
  `T3CODE_MOBILE_OTLP_TRACES_DATASET` and `T3CODE_MOBILE_OTLP_TRACES_TOKEN` (aliases
  `EXPO_PUBLIC_OTLP_TRACES_DATASET` and `EXPO_PUBLIC_OTLP_TRACES_TOKEN`, `:129`, `:134`).
- **Trigger:** spans around T3 Connect and connection work. On by default when the build has a URL,
  a dataset and a token (`apps/mobile/src/features/cloud/publicConfig.ts:89`;
  `connectionTracesEnabled !== false`); a build without them sends nothing.
- **Data sent:** as T4, with service `t3code-mobile`, app version, Expo session ID and release
  channel.
- **User's control:** the connection traces switch in the mobile app's diagnostics settings.
- **Category:** telemetry.
- **Risk:** low: content-free connection spans with an Expo session ID, and only around Connect.
- **Recommendation:** remove under GEN-4. Removed by #2: the mobile tracing, its build-time URL,
  dataset and token (`T3CODE_MOBILE_OTLP_TRACES_*`, `EXPO_PUBLIC_OTLP_TRACES_*`), and the
  connection traces switch.

#### T6. Mobile performance metrics and crash reports

- **Component:** mobile, through the `expo-observe@58.0.19` dependency.
- **Code:** `apps/mobile/src/features/observability/observe.ts` (installs a global error
  handler on import, reports unhandled promise rejections, turns dispatch on unless the crash
  report preference is false); endpoint set at `apps/mobile/app.config.ts:24` and `:515`; the
  relay accepts logs, metrics and traces (`packages/contracts/src/relay.ts:1309`) and forwards
  them to Axiom in `infra/relay/src/mobileTelemetry/MobileTelemetry.ts`.
- **Destination:** the relay's `/v1/mobile/observe` (`T3CODE_RELAY_URL`, upstream's
  `relay.t3.codes` in release builds), which forwards to Axiom. Without a relay URL the
  endpoint is `observe.invalid` and dispatch is off.
- **Trigger:** every launch (cold and warm launch, bundle load and time-to-first-render
  metrics, which `expo-observe` collects on its own), JavaScript errors, unhandled rejections
  and native crashes; on by default in builds with a relay URL.
- **Data sent:** what `expo-observe` collects (read in its package source: `ios/Event.swift`,
  `ios/Observability.swift`): the launch metrics; error messages and stack traces; app ID,
  version, EAS build ID and update details; device name, model and OS; language; a session ID;
  and a persistent per-install EAS client ID on every export. Error messages can contain user
  content.
- **User's control:** the crash reports switch in the mobile app's settings, which turns all of
  it off.
- **Category:** telemetry (with crash or error reporting); removed with the rest under GEN-4.
- **Risk:** low. On by default, and the install ID makes it a per-install record.
- **Recommendation:** remove under GEN-4. Removed by #2: the `expo-observe` dependency,
  `observe.ts`, its endpoint config and the crash reports switch. The app no longer calls the
  relay's `/v1/mobile/observe`; the route in `packages/contracts/src/relay.ts` and `infra/relay`
  is outside #2 and unchanged.

#### T7. Clerk SDK telemetry

- **Component:** the `@clerk/*` dependencies in web, desktop and mobile.
- **Code:** `@clerk/shared@4.49.0`, `dist/_chunks/telemetry-*.mjs`: the collector posts to
  `https://clerk-telemetry.com` (`/v1/event`, `/v1/logs`) only when the publishable key is a
  development instance's; it is off for a production key (`pk_live_…`, as in `.env.example`).
  At that commit the app never passed `telemetry: false`.
- **Destination:** `clerk-telemetry.com` (Clerk).
- **Trigger:** only in a build whose Clerk key is a development instance's, for example a fork
  running its own test Clerk; off in upstream's release builds.
- **Data sent:** SDK name and version, component and method usage events, the instance type,
  the publishable key.
- **User's control:** `CLERK_TELEMETRY_DISABLED` where the SDK reads `process.env`; none in the
  app.
- **Category:** telemetry.
- **Risk:** low: only with a development Clerk key, and it sends SDK usage events, not user data.
- **Recommendation:** remove under GEN-4 by passing `telemetry: false` to Clerk's providers. Done
  in #2: the web, desktop and mobile `ClerkProvider`s pass `telemetry={false}`, and the patch to
  `@clerk/expo-native-components` starts the native iOS and Android Clerk SDKs with
  `telemetryEnabled: false`.

### Update checks

#### U1. Desktop auto-update

- **Component:** desktop, through `electron-updater`.
- **Code:** `apps/desktop/src/updates/DesktopUpdates.ts:69`, `:70` (15 s delay, 1 h poll), `:1243`,
  `:1246`, `:1512` (mirror from a managed policy), `:1535` (no automatic download);
  `apps/desktop/src/electron/ElectronUpdater.ts`; the release-key check before a download at
  `:818`, `apps/desktop/src/updates/DesktopReleaseVerifier.ts`; feed baked into `app-update.yml` by
  `scripts/build-desktop-artifact.ts:2710` from `T3CODE_DESKTOP_UPDATE_REPOSITORY` or
  `GITHUB_REPOSITORY`; remote update requests from a client,
  `apps/server/src/cloud/selfUpdate.ts:158`, `:185` to
  `apps/server/src/desktopUpdate/DesktopAppUpdate.ts:154`, `:177`, run by
  `apps/desktop/src/updates/DesktopRemoteUpdates.ts:288` (check), `:304` (download), `:521`
  (install), `:235` (channel switch), listening from `apps/desktop/src/app/DesktopApp.ts:443`.
- **Destination:** GitHub releases (`github.com`, `api.github.com`, release asset downloads) of
  the repository the build was published from, so a fork's build checks the fork's releases.
- **Trigger:** packaged builds, 15 seconds after start, then every 4 hours; on by default. An upstream
  sync made it every hour, and the check also runs 15 seconds after the machine wakes. Since GEN-36
  these automatic checks are off by default: they run only while **Automatic update checks**
  (Settings → About; `automaticUpdateChecks` in the desktop settings file,
  `apps/desktop/src/settings/DesktopAppSettings.ts`) is on, and turning it off stops them at once
  (`apps/desktop/src/updates/DesktopUpdates.ts`, `syncAutomaticChecks`). The window shown when the
  backend cannot start also checked by itself; with the switch off it waits for its own **Check for a
  newer version** button (`apps/desktop/src/app/DesktopStartupRecovery.ts`). With it off, the feed is
  asked only when the user presses that button or Check for Updates, switches the update
  track, or a paired client asks. Also, for
  an environment the desktop app serves, a client's Update server or Update everything action, or
  the mobile app's update action, from any paired device, has the desktop app check, download and
  install through this feed, and may switch its update channel
  (`apps/web/src/components/ServerUpdateAction.tsx:294`, `:331`;
  `apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx:147`, `:166`).
- **Data sent:** the request for the release feed, and before a download, GETs for the release's
  `SHA256SUMS`, `SHA256SUMS.sig` and the `latest*.yml` they list. electron-updater never downloads on
  its own (`setAutoDownload(false)`). Until GEN-129, a download started only when the user, on the
  desktop or from a paired client, chose to update. Since that upstream sync, an automatic check
  that finds a release also downloads it in advance, without installing it
  (`apps/desktop/src/updates/DesktopUpdates.ts:1369`, `pollForUpdates`), so with **Automatic update
  checks** on, a download can start without the user asking; with the switch off, there is none. Installing a `.deb` update runs `dpkg` or `apt`, falling back to
  `apt-get install -f -y`, which can reach the distribution's package mirrors
  (`apps/desktop/src/electron/ElectronUpdater.ts:98`).
- **User's control:** **Automatic update checks** (off by default since GEN-36);
  `T3CODE_DISABLE_AUTO_UPDATE`, which turns the updater off entirely and wins over the switch; the
  update channel in Settings; a managed policy's feed URL or channel block.
- **Category:** update check.
- **Risk:** low: a plain feed request to the fork's own releases. A download without the user asking
  happens only after they turn on automatic checks, and goes to the same releases.
- **Recommendation:** keep; confirm the fork's release builds set the fork's repository.

#### U2. Model manifest

- **Component:** server.
- **Code:** `apps/server/src/provider/ModelManifest.ts:28` (URL), `:239` (refresh), `:254` (setting
  gate), `:257` (fetch); refreshed by `apps/server/src/provider/Drivers/CodexDriver.ts:281`,
  `apps/server/src/provider/Drivers/ClaudeDriver.ts:297`,
  `apps/server/src/provider/Drivers/AntigravityDriver.ts:692` and
  `apps/server/src/provider/ProviderRegistry.ts:697` (the hourly refresh on every provider snapshot
  sync and at boot, called at `:726`, `:1146`), `:973`, `:1438`, `:1465`; compatibility policy
  `apps/server/src/provider/providerCompatibility.ts`.
- **Destination:** `raw.githubusercontent.com`, the file
  `apps/server/src/provider/model-manifest.json` on upstream's (`pingdotgg/t3code`) `main`.
- **Trigger:** provider status checks, at most hourly once a fetch is accepted (every 5 minutes when
  a user opens the model list, `apps/web/src/components/chat/ProviderModelPicker.tsx:149`,
  `apps/mobile/src/features/threads/ThreadSettingsSheet.tsx:1163`, `apps/server/src/ws.ts:2532`); a
  failed, undecodable or older response is retried after 5 minutes
  (`apps/server/src/provider/ModelManifest.ts:37`, `:249`, `:265`); at once, bypassing those limits,
  after a provider update through V3 Studio or a provider refresh the user starts (`forceRefresh`, `:285`);
  on by default.
- **Data sent:** a plain GET.
- **User's control:** the provider update checks setting (`enableProviderUpdateChecks`,
  default on, `packages/contracts/src/settings.ts:1474`; off by default since GEN-36).
- **Category:** update check.
- **Risk:** meaningful. Upstream's `main` changes, without a release, which models the fork's
  app lists and its compatibility policy. A `broken` status stops the app opening provider
  sessions (`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:85`), and the policy
  refuses provider updates and names the version a targeted update installs
  (`apps/server/src/provider/providerMaintenanceRunner.ts:565`).
- **Recommendation:** remove under GEN-1: use the bundled manifest, or point at the fork's own.
  Done by #7, with the bundled manifest only: `ModelManifest.layer` serves the manifest built
  into the release and fetches nothing, so models and the compatibility policy change with a
  release. The service keeps its refresh calls, which return the bundle, and a disk cache an
  earlier build wrote is no longer read. The provider update checks setting now covers only U3.

#### U3. Provider version checks

- **Component:** server and provider packages.
- **Code:** npm lookup `packages/provider-core/src/server/maintenanceResolver.ts:1515`, gated at
  `:1620`, through `resolveLatestProviderVersion` (`:1552`) on each status check (cached an hour
  when found, a minute when not, `packages/provider-core/src/server/ProviderLatestVersions.ts:12`,
  `:13`); for a CLI installed through a package manager, the resolver runs that package manager in
  the user's environment (`packages/provider-core/src/server/maintenanceResolver.ts:416`): `brew
  info --json=v2` (`:1164`), `mise latest` (`:815`), `choco search` (`:926`), `pnpm outdated -g`
  (`:491`), `npm outdated -g` (`:543`), `npm pack --dry-run` (`:654`), `bun outdated -g` (`:685`),
  `npm view` (`:1332`). Per provider: `apps/server/src/provider/CodexInstallation.ts:40`
  (`registry.npmjs.org/@openai/codex`), `apps/server/src/provider/Drivers/CodexDriver.ts:112`
  (`releases.openai.com`), `apps/server/src/provider/Drivers/ClaudeMaintenance.ts:21`
  (`downloads.claude.ai`), `apps/server/src/provider/antigravityCliRelease.ts:4`, `:43` (a Google
  Cloud Run manifest service and `storage.googleapis.com`),
  `packages/provider-fx/src/server/maintenance.ts:19` (`releases.fx.sh`),
  `packages/provider-muse/src/server/maintenance.ts:104` (`api.meta.ai`, from the status refresh's
  advisory for an enabled, installed Muse that mise doesn't own, `:145`; until #17, the Muse driver
  also asked it on every fresh maintenance lookup, a provider refresh at startup included, Muse
  enabled and installed or not, as GEN-11's Connections job saw; since #17 that fresh lookup asks
  only for an enabled Muse whose launcher was found, since only the launcher's update needs Meta's
  channel (a mise-owned Muse looks its latest version up through mise),
  `packages/provider-muse/src/server/driver.ts:156`). The other drivers' latest-version lookups run
  only through the gated advisory, the update runner or the install-state subscriptions below.
  Install-state
  subscriptions: `apps/server/src/provider/providerInstallation.ts:179` (routed at
  `apps/server/src/ws.ts:2761`) runs `checkForUpdate`: for a V3 Studio-managed Codex install,
  `apps/server/src/provider/CodexInstallation.ts:356`, `:329` (npm's latest and the release's
  checksum list from `github.com/openai/codex/releases`, `:41`, `:337`, at most hourly, `:38`); for
  Antigravity, `apps/server/src/provider/AntigravityInstallation.ts:1576`, `:1240` (the Cloud Run
  manifest, hourly, with no installed check).
  Check agents now (GEN-37): `server.refreshProviders` with `checkForUpdates`
  (`apps/server/src/ws.ts:2545`), sent only by the button's press
  (`apps/web/src/components/settings/CheckAgentsNowRow.tsx`,
  `apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx`), refreshes each
  enabled provider (its own check finds whether it is installed) with `UpdateCheckRequested`
  (`packages/provider-core/src/server/ProviderLatestVersions.ts:20`, false unless that request sets it)
  set, after clearing the cached versions: the gated advisory above
  (`packages/provider-core/src/server/maintenanceResolver.ts:1620`) and Muse's
  (`packages/provider-muse/src/server/maintenance.ts:134`) then look the version up once, and
  Antigravity's and a managed Codex install's release checks run past their hourly limit
  (`apps/server/src/provider/AntigravityInstallation.ts:1245`, one lookup for instances checked
  together; `apps/server/src/provider/CodexInstallation.ts:363`, started from the probe at
  `apps/server/src/provider/Drivers/CodexManagedProvider.ts:80`). A plain refresh arriving while a
  check is still under way waits for its answer, and what it found is still offered. Same hosts and package managers as
  the advisory and the install-state subscriptions; no others.
- **Destination:** `registry.npmjs.org`, `github.com` and each vendor's release endpoint above;
  for the package managers, whatever registries and services they use by themselves, which is
  outside this audit (see Limits).
- **Trigger:** provider status refresh for each provider that is enabled and installed; on by
  default until GEN-36, which turned the setting off by default, so with no setting changed only the
  user's requests look a version up: Check agents now (GEN-37; on request, like U4 and U5), which
  looks each enabled, installed provider's version up once, whatever the setting, and the update
  runner (Update now or Update all). The clients offer those update actions only for a provider whose
  advisory is behind the latest version, so with the setting off they appear only after Check agents
  now finds one behind; that answer stays offered until the provider's installed version changes, and
  nothing repeats the lookup. Also, opening Antigravity's provider settings, or the setup section of a Codex instance
  in managed mode (settings or the Welcome page; managed mode is not the default), makes the server
  look up the release at most hourly, installed or not
  (`apps/web/src/components/settings/ProviderSetupSection.tsx:116`,
  `apps/web/src/components/settings/CodexSetupSection.tsx:291`), unless provider update checks are
  off.
- **Data sent:** the package or channel name.
- **User's control:** the provider update checks setting (Settings → Maintenance), off by default
  since GEN-36; with it off, only the user's own requests ask: Check agents now, and the update
  runner's version checks around Update now or Update all. A value a user saved stays as they set
  it; the server stores only values that differ from the default, so a server where it was never
  changed (or set back to on) now has it off.
- **Category:** update check.
- **Risk:** low: version lookups that name only the package or channel.
- **Recommendation:** keep. Since #5, the provider CLIs' own update checks are off where the
  server starts them, since V3 Studio offers their updates itself: every provider CLI's environment
  (`packages/provider-core/src/server/instanceEnvironment.ts`) carries Claude Code's
  `DISABLE_AUTOUPDATER=1`, `OPENCODE_DISABLE_AUTOUPDATE=true`, Pi's `PI_SKIP_VERSION_CHECK=1` and
  Kiro's `KIRO_NO_AUTO_UPDATE=1` (documented for Windows), unless the user set them; so do the
  vendor install scripts the Welcome page's Set up runs (GEN-54, [C14](#c14-managed-provider-installs)).
  A terminal opened for a provider is the user's own shell and gets none of them. Codex's
  `check_for_update_on_startup` covers only its interactive TUI, not the `app-server` the server
  runs. Muse already ran with `MUSE_NO_AUTO_UPDATE=1`; the Cursor SDK, Antigravity, fx and the ACP
  registry agents document no switch.
  Forge CLIs the server starts (C7) check for their own updates too. Since #7, the server sets
  Gitea's `gt` switch, `GITEA_CLI_NO_UPDATE_NOTIFIER=1` (its gt-environment(1) page and the
  `gitea/cli` README), in its own environment at start (`apps/server/src/cliUpdateCheckOptOuts.ts`),
  unless the user set it, so every command it runs, its terminals and agent shells inherit it; in a
  terminal, a value the user's shell profile sets wins (the owner kept the terminals in, #17, with
  a test in `apps/server/src/terminal/Manager.test.ts`).
  #15 adds GitHub's and GitLab's to the same table: `GH_NO_UPDATE_NOTIFIER=1` and
  `GH_NO_EXTENSION_UPDATE_NOTIFIER=1` (`gh help environment`; gh 2.106.1 checks github.com daily,
  only when both its outputs are a terminal, so the server's own runs never did, but agent shells
  and terminals could), and `GLAB_CHECK_UPDATE=0` (glab's configuration docs; glab 1.135.0 checks
  gitlab.com daily after any command but a few machine-run ones, terminal or not), kept unset when
  the user set its other name, `CHECK_UPDATE`. The Azure CLI has no switch: in az 2.94.0,
  `az --version` asks `azcliprod.blob.core.windows.net` for the newest release on every run, and its
  help pages weekly. Every `az` command, discovery's `az version` and `az account show` included,
  also asks there (a HEAD on `/cli` and the `pyproject.toml` of `azure-cli-core` and
  `azure-cli-telemetry`) when `versionCheck.json` in its config directory holds no versions: on the
  first run after an install, on the second after an update (the first notices the new release and
  only empties the cache, `util.py:1525`), or on every run if that file can't be saved. az calls
  `handle_version_update()` as it starts, with no setting read on the way
  (`azure-cli-core/azure/cli/core/__init__.py:105`, `util.py:1516`, `:357`, `:328`);
  `auto-upgrade.enable`, off by default, gates only its post-command upgrade. Discovery probed it
  with `az --version`; #15 probes `az version --output yaml`, which makes no release lookup of its
  own, only the startup check above when the cache is empty (an `az` older than 2.9.0, which has no
  `az version`, now shows as failing its probe in discovery).
  Graphite's `gt`, which forge discovery runs as `gt version` when it is the `gt` on the `PATH`,
  checks for upgrades in its command runner and documents no switch.

#### U4. `v3studio` CLI release lookups and `v3studio update`

- **Component:** server and CLI.
- **Code:** `apps/server/src/cloud/npmRelease.ts:66` (and `npm view t3@<spec>` at `:90`), queried by
  the update track dialog through `packages/client-runtime/src/state/server.ts:1706` (refreshed
  every 5 minutes while open); `apps/server/src/cli/update.ts:123` and
  `packages/shared/src/cliRelease.ts:4`, `:136` (`v3studio update`);
  `apps/server/src/cloud/pinnedRuntime.ts:159` (the pinned runtime the background service and server
  self-update install); server self-update `apps/server/src/cloud/selfUpdate.ts:148` (release base
  URL: a managed mirror or `T3CODE_RELEASE_BASE_URL`, else the fork's, upstream's before #7,
  `packages/shared/src/cliRelease.ts:46`), `apps/server/src/cloud/selfUpdate.ts:217` (download),
  reached, on a background-service server (a desktop-served one hands off to U1 at
  `apps/server/src/cloud/selfUpdate.ts:185`), through `apps/server/src/ws.ts:2763`, `:2765` from
  `apps/web/src/components/ServerUpdateAction.tsx:148`,
  `apps/web/src/components/sidebar/useUpdateEverything.ts:239` and
  `apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx:166`, and from the
  outdated-host update (`packages/client-runtime/src/connection/outdatedHostUpdate.ts:82`, offered
  at `apps/web/src/components/ServerUpdateAction.tsx:422` from
  `apps/web/src/components/settings/SavedEnvironmentRows.tsx:404` and at
  `apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx:242`); `v3studio service
  install` at `apps/server/src/cloud/bootService.ts:1321`, also reached from `v3studio up` and `v3studio
  connect` (`apps/server/src/cli/up.ts:396`, `:501`) and the deprecated `v3studio service update`
  (`apps/server/src/cli/service.ts:281`) through `reconcileService`
  (`apps/server/src/cli/service.ts:111`, `:145`).
- **Destination:** `api.github.com` / `github.com` releases of the fork, `horststaley/v3studio`;
  before #7, `registry.npmjs.org` (package `t3`, upstream's) and the releases of `pingdotgg/t3code`.
- **Trigger:** opening the update track dialog; running `v3studio update`; a client's Update server or
  Update everything action; `v3studio service install`, `v3studio up` or `v3studio connect`, which download the
  runtime only when this version's isn't already pinned
  (`apps/server/src/cloud/pinnedRuntime.ts:557`). Not in the background: the upstream sync in GEN-129
  brought a background service's hourly lookup and download of the newest release
  (`apps/server/src/cloud/selfUpdate.ts:327`, `stageLatest`), which the fork keeps off
  (`STAGES_UPDATES_IN_BACKGROUND`, `apps/server/src/cloud/selfUpdate.ts:61`; the privacy check guards it).
- **Data sent:** the version or channel. `v3studio update` sends a GitHub token to `api.github.com`
  when the user passes one, and otherwise `GH_TOKEN` or `GITHUB_TOKEN` from the environment if
  set (`apps/server/src/cli/update.ts:87`).
- **User's control:** these run only on those actions. `T3CODE_RELEASE_BASE_URL` repoints the
  runtime download of `v3studio update`, server self-update and `v3studio service install` (with `v3studio up` and
  `v3studio connect`) (`apps/server/src/cli/update.ts:581`, `apps/server/src/cloud/bootService.ts:829`),
  though `v3studio update` still looks up the version on GitHub, in the fork's releases (upstream's
  before #7) (`apps/server/src/cli/update.ts:477`); a managed policy mirror repoints `v3studio update`'s lookup and
  download (`apps/server/src/cli/update.ts:448`, `:478`) and the self-update download, but not the
  service install's.
- **Category:** update check.
- **Risk:** meaningful for a fork until #7: they installed or offered upstream's builds in place
  of the fork's.
- **Recommendation:** remove under GEN-1, or point them at the fork's own releases. Done by #7,
  pointed at the fork: the one release-repository constant (`CLI_RELEASE_REPOSITORY`,
  `packages/shared/src/cliRelease.ts`) is `horststaley/v3studio`, so `v3studio update`, the pinned
  runtime, server self-update and `v3studio service install` resolve the fork's GitHub releases. The
  update track dialog's lookup (`apps/server/src/cloud/npmRelease.ts`, its RPC name kept for older
  clients) reads the fork's release list instead of npm; a GitHub release carries no database
  migration number, so a switch that crosses tracks stops at its "predates database checks"
  notice until the fork's releases publish one. Like `v3studio update`, it lists releases from GitHub,
  not a `T3CODE_RELEASE_BASE_URL` mirror, and unlike it, sends no GitHub token, so it is subject to
  GitHub's unauthenticated rate limit. The fork has published no releases yet, so these paths find
  none until it does.

#### U5. Mobile environment update check

- **Component:** mobile.
- **Code:** `apps/mobile/src/features/settings/environment-maintenance.ts:59`, `:67`;
  `apps/mobile/src/features/settings/environmentUpdateCheck.ts:45`.
- **Destination:** GitHub releases of the fork, `horststaley/v3studio` (release page, Atom feed,
  `api.github.com`); of `pingdotgg/t3code` before #7.
- **Trigger:** opening an environment's update screen.
- **Data sent:** the request; the environment's version decides which releases it reads.
- **User's control:** runs only on that screen.
- **Category:** update check.
- **Risk:** meaningful for a fork until #7: it offered upstream's versions, and accepting the offer
  made a background-service server install upstream's build through U4's self-update (a desktop-served
  environment installs what its own feed offers, U1).
- **Recommendation:** remove under GEN-1, or point it at the fork's releases. Done by #7: it
  reads `CLI_RELEASES_PAGE_URL`, now the fork's.

#### U6. Mobile over-the-air updates

- **Component:** mobile, through `expo-updates`.
- **Code:** `apps/mobile/app.config.ts:261` (`url: https://u.expo.dev/d763fcb8-…`, upstream's
  EAS project, `checkAutomatically: "ON_LOAD"`); project ID again at `:514`, owner `pingdotgg`
  at `:518`. The app's own update code: `apps/mobile/src/features/updates/app-updates.ts:499`
  (`installAppUpdateChecks`), `:481` (recheck after 15 minutes away), `:228`
  (`checkForUpdateAsync`), `:241` (`fetchUpdateAsync`), `:294`, `:375` (`reloadAsync`), `:431`
  (install prompt after 30 minutes in the foreground), called at `apps/mobile/src/App.tsx:219`;
  manual check in `apps/mobile/src/features/settings/SettingsAboutRouteScreen.tsx:74`.
- **Destination:** `u.expo.dev` (Expo's update service), upstream's project.
- **Trigger:** every launch, each return to the foreground after 15 minutes or more away, and
  the About screen's check; on unless the build set `T3CODE_MOBILE_UPDATES_ENABLED=0`. The app
  downloads an update and restarts into it during the session: at the next backgrounding, after
  a prompt once it has waited 30 minutes in the foreground, or at once from the About screen.
- **Data sent:** runtime version, platform, channel, the current update's ID and a per-install
  client ID, in Expo's update protocol headers (from `expo-updates`' protocol, not observed
  here).
- **User's control:** none in the app.
- **Category:** update check.
- **Risk:** meaningful for a fork: a fork's build that keeps this config asks upstream's EAS
  project for JavaScript updates, and would download and run one whose runtime version matches.
- **Recommendation:** remove under GEN-1, or point it at the fork's own EAS project; either way
  `app-updates.ts` as well as the config. Done by #7, removed: `updates` is `{ enabled: false }`
  with no URL, and `app-updates.ts`, its start in `App.tsx` and the About screen's check are gone.
  The mobile **Settings → Diagnostics** screen went with them: it read startup crashes from
  expo-updates' log, which only the enabled updater's error recovery writes, so it could show none.
  The EAS project ID and owner stayed, as build and push configuration, until GEN-15 removed them:
  the fork has no EAS project, so `app.config.ts` names neither.

#### U7. SSH host runtime download

- **Component:** desktop, `packages/ssh`.
- **Code:** `apps/desktop/src/ssh/DesktopSshEnvironment.ts:96` (asks for the desktop app's own
  version, release base URL only from `T3CODE_RELEASE_BASE_URL`), `packages/ssh/src/tunnel.ts:1190`
  (base URL from `cliReleaseDownloadBaseUrl`), `:575` (the remote script fetches `SHA256SUMS` and
  `SHA256SUMS.sig`, checks the signature with `ssh-keygen`, then fetches the archive and runs it); default base URL `packages/shared/src/cliRelease.ts:46`.
- **Destination:** `github.com` release downloads of the fork, `horststaley/v3studio` (of
  `pingdotgg/t3code` before #7), fetched by the remote host with `curl` or `wget`.
- **Trigger:** the user adds or opens an SSH environment whose host has no matching `v3studio`
  runtime.
- **Data sent:** GETs for the checksum list, its signature and the archive, from the SSH host.
- **User's control:** `T3CODE_RELEASE_BASE_URL` picks a mirror; installing `v3studio` on the host
  first skips the download.
- **Category:** update check (a runtime install).
- **Risk:** meaningful for a fork until #7: the SSH host ran upstream's build, checked only against
  a checksum list from the same place.
- **Recommendation:** remove under GEN-1, or point it at the fork's own releases. Done by #7: the
  default base URL follows `CLI_RELEASE_REPOSITORY`, now the fork's.

### User-requested services and other connections

#### C1. T3 Connect

- **Component:** server and CLI, web, desktop, mobile.
- **Code:** `apps/server/src/cloud/CloudLink.ts`, `apps/server/src/cloud/CliTokenManager.ts`,
  `apps/server/src/cloud/ManagedEndpointRuntime.ts`, `apps/server/src/cloud/publicConfig.ts:55`
  (`T3CODE_RELAY_URL`), `:69`, `:80` (hosted app for approvals),
  `packages/shared/src/relayClient.ts`, `packages/client-runtime/src/relay/managedRelay.ts`;
  reachability `apps/server/src/cloud/ConnectReachability.ts:32` (Cloudflare tunnel edge hosts),
  `:39` (`https://1.1.1.1/dns-query`); `cloudflared` download
  `packages/shared/src/relayClient.ts:34` (`T3CODE_CLOUDFLARED_PATH`), `:103` (pinned release
  URLs and SHA-256s), `:481` (download), `:602` (install), wired at
  `apps/server/src/cli/connect.ts:542` and `apps/server/src/server.ts:356` (gated by the managed
  policy at `:357`); configuration in `.env.example`.
- **Destination:** the relay (`relay.t3.codes` in upstream's builds and `.env.example`), Clerk
  (`clerk.t3.codes`), Cloudflare (managed tunnel via `cloudflared`, `*.argotunnel.com`, and
  Cloudflare's DNS-over-HTTPS at `1.1.1.1`), `github.com` release downloads of
  `cloudflare/cloudflared` when no suitable `cloudflared` is installed, the hosted app
  (`app.t3.codes`, served from `latest.app.t3.codes`, or `nightly.app.t3.codes`); `t3.chat`, when the user links a T3 Chat account
  to raise the tunnel cap (relay endpoints `packages/contracts/src/relay.ts:1139`, `:1144`,
  `:1149`, started from `apps/web/src/components/clerk/useT3ChatLink.ts:37`; subscription link
  `apps/web/src/components/cloud/TunnelUsage.tsx:16`); `sentry.io` (the pinned `cloudflared`'s
  own crash reporting, see User's control).
- **Trigger:** only after the user signs in to T3 Connect and links an environment; the
  reachability check runs every 5 minutes while a managed tunnel is configured.
- **Data sent:** account sign-in with Clerk, and on mobile with the identity provider the user
  picks: Apple, or Google through its native SDK in builds with the Google client IDs, contacted
  from the phone (`apps/mobile/src/features/cloud/AccountView.tsx:46`,
  `apps/mobile/app.config.ts:395`, `:506`; SDK behaviour, not observed); environment ID, signing
  keys, link and tunnel requests to the relay; the tunnel hostname to Cloudflare's DNS; client
  traffic to the environment goes through the Cloudflare tunnel; webhook requests for scheduled
  tasks go through the relay ([C17](#c17-scheduled-task-webhooks-through-the-relay)); an outside MCP
  client's authorize request at the tunnel hostname is redirected to the hosted app's
  `/approve-agent` with its whole OAuth query and the environment ID in the URL
  (`apps/server/src/auth/mcpOAuthHttp.ts:29`, `:87`, `:93`, `:150`).
- **User's control:** signing in and linking; `T3CODE_RELAY_URL` and the Clerk variables pick
  the deployment; a build without them has no Connect; `T3CODE_CLOUDFLARED_PATH` uses an
  installed `cloudflared`, whose download is otherwise checked against a SHA-256 pinned in the
  source. `cloudflared` runs with `--no-autoupdate`
  (`apps/server/src/cloud/ManagedEndpointRuntime.ts:830`), so it makes no update checks of its
  own. It does carry its own crash reporting: in the pinned `cloudflared` 2026.10.4's source
  (read, not run), `tunnel run` initialises Sentry with a `sentry.io` DSN
  (`cmd/cloudflared/tunnel/cmd.go:50`, `:330`) and reports some recovered panics
  (`stream/stream.go:124`); its Sentry address is hard-coded, and `cloudflared` has no setting to
  turn it off. GEN-14 (#15) read further: the tunnel command's own errors, other than common network
  ones, go to Sentry too (`cmd/cloudflared/main.go:176`, `:194`), and so do QUIC crypto errors under
  strict post-quantum mode (`supervisor/tunnel.go:682`). The bundled `sentry-go` 0.43.0 reads
  `SENTRY_DSN` only when the code passes no DSN, and names each event with the machine's hostname
  (its `client.go`), so no variable turns it off. Nothing was observed; it is a dependency's crash
  reporting, low risk, and sits behind a Connect link.
- **Category:** user-requested service (with a dependency's crash reporting).
- **Risk:** low. Note that `.env.example` points source builds at upstream's production relay
  and Clerk.
- **Recommendation:** keep; whether the fork runs its own relay is outside this audit. Keeping
  `cloudflared` keeps its Sentry reports; only patching or replacing it would stop them. On GEN-14
  the owner kept it, listed in `docs/user/telemetry.md`. On GEN-15 the owner chose upstream's
  `cloudflared` again over building one without Sentry, so the fork's builds keep it.

  **Removed by GEN-33 (#33).** V3 Studio has no T3 Connect: no build or server can turn it on,
  whatever settings it is given. The server's relay URL and CLI sign-in settings always fail without
  reading `T3CODE_RELAY_URL` or the Clerk variables (`apps/server/src/cloud/publicConfig.ts`; the
  factories there that still read them are only for tests), and builds drop the relay URL and every
  Clerk setting from the environment and the `.env` files before anything reads them
  (`scripts/lib/public-config.ts`), so no web, desktop or mobile build has them either;
  `.env.example` holds none. The running server's managed policy always says no to Connect
  (`apps/server/src/policy/ManagedPolicy.ts`, `connectRemoved`), so a link stored in the secrets
  folder, for example one copied from T3 Code, is removed at startup without contacting anyone, and
  the services that would use it (publishing agent activity, waking held webhooks, the relay's
  webhook URL and its delivery proof, the tunnel reachability check) read none of it even if it
  stays (`apps/server/src/cloud/secretsWithoutConnect.ts`). Linking is refused, no connector or
  `cloudflared` is installed or started, and Connect-paired sessions are revoked. The CLI has no
  `connect` command. The relay service (`infra/relay`) and the workflows that deployed and previewed
  it are deleted, and the upstream sync keeps them out. A server started with the relay and Clerk
  settings, and with a stored link, all pointing at local stand-ins contacted none of them, and
  pairing still worked. `scripts/lib/privacy-check.ts` fails if any of this comes back, and its
  bundle scan fails on the relay's or Clerk's host, or upstream's Clerk key, in a built bundle. T3
  Connect's code stays in the source, unused, so upstream's changes still merge.

  **Its surface removed by GEN-33 (#36).** Builds without Connect hide the screens and commands
  that still offered it or its services: the guest links row (Settings → Labs, and settings
  search) and the Share with guest actions, the hosted MCP wizard's openers (the command palette,
  Sharing & access), the relay scopes in the permission lists
  (`packages/shared/src/authScopeOptions.ts`), `t3 up --connect`, `t3 auth connect-device` and the
  admin templates' Connect control. The webhook address notes
  (`packages/client-runtime/src/webhookAddress.ts`), the network-access warning, the manual MCP
  approval page and the CLI's help text no longer point to it.
  `scripts/lib/privacy-check.ts` fails if one comes back.

#### C2. Clerk loaded at startup

- **Component:** web, desktop renderer, mobile.
- **Code:** `apps/web/src/main.tsx:25` (imports the Clerk shell whenever the build has a Clerk
  key and relay URL), `apps/web/src/components/clerk/BrowserManagedAuthShell.tsx`,
  `apps/web/src/components/clerk/ElectronManagedAuthShell.tsx`; desktop CSP allows Clerk and
  `challenges.cloudflare.com` (Turnstile) at `apps/desktop/src/electron/ElectronProtocol.ts:73`.
  Mobile mounts `ClerkProvider` in `apps/mobile/src/features/cloud/CloudAuthProvider.tsx:54`
  when it has cloud config.
- **Destination:** `clerk.t3.codes`, Clerk's Frontend API for upstream's instance (decoded from
  the publishable key); the browser build also loads Clerk's script from it.
- **Trigger:** every start of a build with the Connect config, before the user signs in: the
  desktop app and mobile always; a browser only for the hosted web app on the Clerk key's domain
  over HTTPS, since a production key is skipped on other origins
  (`apps/web/src/cloud/publicConfig.ts:45`).
- **Data sent:** Clerk's environment and client requests, with Clerk's client cookie.
- **User's control:** none, short of a build without the config.
- **Category:** other.
- **Risk:** low: an account service contacted on every start by people who never use it.
- **Recommendation:** remove under GEN-1: load Clerk only when the user starts a T3 Connect
  sign-in. Done by #5: the desktop app, mobile and the web app away from the hosted app load Clerk
  only once the user chooses to sign in to T3 Connect (the settings sidebar or the T3 Connect row
  of Sharing & access on desktop and web, adding a connection on mobile), and at later starts only
  while an account stays signed in there. Signing out stops it for the next start, as does Clerk
  confirming no account at a later start, after a sign-in the user didn't finish. A session kept
  from before this change, such as in an upstream T3 Code profile, comes back on the first sign-in
  click without signing in again. The hosted web app, whose pages are mostly Connect's, still
  loads it at startup.

  **Removed by GEN-33 (#33).** No build has a Clerk key or a relay URL ([C1](#c1-t3-connect)), so no
  client loads Clerk, at startup or later, and the desktop app's pages no longer allow scripts from
  Clerk or Cloudflare's Turnstile (`challenges.cloudflare.com`) in their Content Security Policy
  (`apps/desktop/src/electron/ElectronProtocol.ts`).

  **Clerk's SDK removed from what ships by GEN-33 (#36).** The web build resolves `@clerk/react`
  and Clerk's Electron React and passkey modules to a signed-out stand-in
  (`apps/web/src/cloud/clerkRemoved.tsx`, `apps/web/vite.config.ts`). The desktop app's main and
  preload bundles resolve `@clerk/electron` to one that only registers the app's link scheme
  (`apps/desktop/src/app/clerkRemoved.ts`, `apps/desktop/vite.config.ts`). Its preload exposes no
  Clerk bridge, which `apps/desktop/scripts/verify-preload-bundle.mjs` checks, and packaging stages
  no Clerk passkey binaries. The mobile app resolves `@clerk/expo` to a stand-in
  (`apps/mobile/src/features/cloud/clerkRemoved.tsx`, `apps/mobile/metro.base.js`), leaves
  Clerk's native components out of autolinking (`apps/mobile/package.json`), and drops Clerk's
  config plugin and its `clerk.t3.codes` associated domains (`apps/mobile/app.config.ts`). The Clerk
  packages are only development dependencies now, kept for types, development and upstream's
  tests, so they're no longer in the apps' runtime or their open-source licenses lists.

#### C3. Agent activity publishing and push notifications

- **Component:** server, mobile, relay.
- **Code:** `apps/server/src/relay/AgentAwarenessRelay.ts:507` (reads the preference), `:562`
  (posts; publishes when `PUBLISH_AGENT_ACTIVITY_SECRET` is `"true"`,
  `apps/server/src/cloud/config.ts:43`); off by default when linking from the web or desktop app
  since #10 (`apps/web/src/components/cloud/ConnectOnboardingDialog.tsx:117`, toggle `:381`,
  applied `:222`) and always on when linking from the mobile app
  (`apps/mobile/src/features/cloud/linkEnvironment.ts:241`); payload
  `packages/contracts/src/relay.ts:119`; mobile registration
  `apps/mobile/src/features/agent-awareness/remoteRegistration.ts:324`,
  `apps/mobile/src/features/agent-awareness/registrationPayload.ts:11`; Android
  `apps/mobile/modules/t3-agent-notifications/android/build.gradle:22` (Firebase Messaging, with
  a Google services file only when the build provides one, `apps/mobile/app.config.ts:310`).
- **Destination:** the relay, which delivers through Apple Push Notification service and
  Firebase Cloud Messaging.
- **Trigger:** the user links an environment to T3 Connect with publishing on (the default from
  the mobile app; from the web or desktop app the user turns it on), and from then on the server
  posts each active thread's state to the relay whether or not a
  phone has registered. Notification permission on a phone governs only whether the relay
  delivers on to Apple or Google. Since #12, Firebase's auto-init is off
  (`firebase_messaging_auto_init_enabled`,
  `apps/mobile/modules/t3-agent-notifications/android/src/main/AndroidManifest.xml`), so the
  app asks Firebase for a token only when it registers with the relay after a T3 Connect sign-in
  (`remoteRegistration.ts:324`, reached from `setAgentAwarenessRelayTokenProvider`). Before, in
  builds with a Google services file, auto-init could register an FCM token with Google at app
  start (Firebase SDK behaviour, not observed here). Firebase Messaging's own delivery metrics,
  logged through Google's Firelog for each message received, are off unless the app turns on
  `delivery_metrics_exported_to_big_query_enabled` (read in firebase-messaging 25.0.1's
  `MessagingAnalytics`); #15 sets it to `false` in the same manifest so it stays off.
- **Data sent:** device ID, label, platform and OS version, app version, push tokens and
  preferences; for each active thread, project and thread titles, phase, headline and detail,
  model name and a deep link.
- **User's control:** the Publish agent activity toggle; notification permission and
  preferences on the phone.
- **Category:** user-requested service.
- **Risk:** low: titles and status go to the relay once linked with publishing on, and on through
  Apple or Google for registered phones; it stays behind a Connect sign-in.
- **Recommendation:** keep. #10 starts the onboarding toggle off in the web and desktop apps;
  the Settings toggle and the mobile app's linking are unchanged. #12 turns Firebase's
  auto-init off on Android.

  **Removed by GEN-33 (#33).** With no T3 Connect link possible ([C1](#c1-t3-connect)), the server
  publishes nothing to a relay and no phone registers with one, so there are no relay-pushed
  notifications; a publishing preference stored before is removed with the link at startup.

  **Firebase Messaging removed from the Android app by GEN-33 (#36).** Autolinking leaves
  `expo-notifications` and the agent notifications module out of the Android app
  (`apps/mobile/package.json`). Those two were what brought in `firebase-messaging`. Metro resolves
  `expo-notifications` to a stand-in there
  (`apps/mobile/src/features/agent-awareness/expoNotificationsRemoved.ts`), and the app config reads
  no Google services file. `.github/workflows/android-apk.yml` fails a build whose release
  classpath has `firebase-messaging`, or whose merged manifest registers a Firebase Messaging
  service. The Agent Activity widget, which only the relay fed, is gone, and no notification setting
  can be reached without a sign-in: the app ignores a `settings/notifications` link in builds
  without Connect (`apps/mobile/src/lib/appLinking.ts`). The iOS app still links `expo-notifications` (Apple's push
  service, not Firebase), with nothing that asks for permission or registers. Leaving it out there
  too is a follow-up, and Fork CI builds no iOS app, so the iOS side of this change wasn't built.

  **GEN-182** uses `expo-notifications` on iOS again, for workflow questions sent by the user's own
  server, not a relay ([C21](#c21-workflow-question-notifications-through-apple)): the app asks for
  permission and fetches a device token only when the user turns that switch on, and again
  after turning it off, to have each server forget it. Since GEN-202, iPhone and iPad builds
  without Connect list that switch's page in Settings and open the `settings/notifications` link;
  Android and Personal Team builds, which get no pushes, do neither.

#### C4. Model providers

- **Component:** server and provider packages; the provider CLIs and SDKs it runs
  (`@anthropic-ai/claude-agent-sdk`, `@cursor/sdk`, `@microsoft/copilot-sdk`, `@muse-code/sdk`,
  Codex, OpenCode, Pi, Kiro, fx, ACP agents).
- **Code:** `apps/server/src/provider/` and `packages/provider-*/`; direct calls include
  `apps/server/src/provider/CodexChatGptModels.ts:39` (`api.openai.com/v1/models`),
  `apps/server/src/provider/CodexChatGptAuth.ts:35` (`auth.openai.com`),
  `apps/server/src/provider/claudeResetCredits.ts:15` (`api.anthropic.com`),
  `packages/provider-cursor/src/server/apiKey.ts:7`,
  `packages/provider-cursor/src/server/CursorSdkCatalog.ts:111`,
  `packages/provider-cursor/src/server/usageLimits.ts`,
  `packages/provider-opencode/src/server/usageLimits.ts`,
  `packages/provider-opencode/src/server/versionProbe.ts` (probes the OpenCode server the user
  configured, with its password),
  `apps/server/src/textGeneration/textGeneratorDrivers.ts` (OpenAI-compatible generators).
- **Destination:** the providers the user configured (OpenAI, Anthropic, Cursor, Google, xAI,
  Meta and others, or a base URL the user gives). Installing a provider's CLI (the Welcome page's
  Set up included) is [C14](#c14-managed-provider-installs); MCP servers signed in to through V3
  Studio are [C19](#c19-mcp-server-sign-in-and-gateway).
- **Trigger:** using a provider; for each installed, enabled provider, the status check starts
  its CLI or SDK (for Claude, `apps/server/src/provider/Drivers/ClaudeDriver.ts:297` and
  `apps/server/src/provider/ClaudeProvider.ts:479`) and refreshes its model list at server start,
  on settings changes and user refreshes, and every 5 minutes by default
  (`packages/contracts/src/settings.ts:1163`) while a client is in the foreground
  (`packages/provider-core/src/server/managedProvider.ts:716`,
  `apps/server/src/provider/ProviderHostLive.ts:58`,
  `apps/server/src/background/BackgroundPolicy.ts:254`); rate limits are read by default on
  each status check, through the provider's own process for Claude (the SDK's usage request,
  `apps/server/src/provider/ClaudeProvider.ts:550`,
  `apps/server/src/provider/Drivers/ClaudeDriver.ts:338`), Codex (its CLI,
  `apps/server/src/provider/CodexProvider.ts:794`, `:993`) and OpenCode v2 (its server,
  `packages/provider-opencode/src/server/driver.ts:581`), and for Cursor with the user's API key
  or a `CURSOR_AUTH_TOKEN` from the server's environment, which goes to a custom endpoint if one
  is set (`packages/provider-cursor/src/server/usageLimits.ts:65`, `:71`, `:76`); for a Codex
  instance signed in with ChatGPT through V3 Studio, each status check also reads the model list from
  `api.openai.com/v1/models` with the ChatGPT access token
  (`apps/server/src/provider/Drivers/CodexManagedProvider.ts:75`, `:153`, `:229`,
  `apps/server/src/provider/CodexChatGptModels.ts:39`); usage access
  (`packages/contracts/src/providerInstance.ts:85`,
  `packages/provider-core/src/server/usageLimits.ts:146`) gates only V3 Studio's own reads of a
  provider's sign-in files: Claude's organization ID and reset credits
  (`apps/server/src/provider/Drivers/ClaudeDriver.ts:225`, `:388`) and OpenCode's legacy Go-key
  usage (`packages/provider-opencode/src/server/driver.ts:567`); title generation sends the first
  message to the selected text generation model.
  GitHub Copilot, which came with upstream under GEN-238, is off until the user turns it on
  (`packages/provider-copilot/src/settings.ts`). The server then starts the `copilot` command the
  user installed, through `@microsoft/copilot-sdk`, with its telemetry off and
  `--no-auto-update`; that command signs in to and talks to GitHub (or the user's `ghe.com`
  address). V3 Studio's own code makes no request to GitHub for it.
  Two more calls came with that sync. With a Cursor API key set and no custom endpoint, each Cursor
  status check asks `api2.cursor.sh` which of the account's plugins are on
  (`GetEffectiveUserPlugins`, `packages/provider-cursor/src/server/enabledPlugins.ts:66`), at most
  every 30 seconds (3 seconds after a lookup that failed), sending only the sign-in made from that
  key. When Codex makes a sound, the server downloads the WAV once from the link Codex's result
  carries, which must be on an `sdmnt….oaiusercontent.com` host (OpenAI's file storage), with no
  sign-in and no redirects (`apps/server/src/provider/CodexSound.ts:95`).
- **Data sent:** prompts, conversation and file content the agent reads, and the user's
  credentials for that provider.
- **User's control:** which providers are enabled and configured; the health refresh interval;
  each instance's usage access, for V3 Studio's own reads of the provider's sign-in files.
- **Category:** user-requested service.
- **Risk:** low: status checks run in the background for every installed, enabled CLI with no
  setting changed, on whatever sign-in it holds (including a `CURSOR_AUTH_TOKEN` from the
  environment). Each provider CLI's own telemetry is outside this audit; the bundled Cursor
  SDK's analytics are noted under Limits.
- **Recommendation:** keep.

#### C5. Usage-limit sources and usage pricing

- **Component:** server.
- **Code:** `apps/server/src/usage/UsageLimitSources.ts:275`, `:287` (polls on the provider health
  interval while a client is in the foreground), `apps/server/src/usage/cliproxyApi.ts:121`
  (`cli-chat-proxy.grok.com`), `:230` (`chatgpt.com/backend-api/wham`), `:374`
  (`api.anthropic.com/api/oauth/usage`); `apps/server/src/usage/UsageService.ts:98`, `:100`, `:624`
  (LiteLLM price table); the Usage screen (`apps/server/src/ws.ts:4477`, from
  `apps/web/src/state/usage.ts:55` and `apps/mobile/src/state/usage.ts:73`) and Wrapped, the yearly
  recap (`packages/client-runtime/src/state/wrapped.ts:275`, GEN-238), read Cursor's billed
  usage history for instances with usage access allowed
  (`apps/server/src/usage/UsageService.ts:1796`,
  `packages/provider-cursor/src/server/CursorUsageAccounts.ts:269`), exchanging the API key at
  `packages/provider-cursor/src/server/apiKey.ts:15` and paging `DashboardService` at
  `packages/provider-cursor/src/server/accountUsage.ts:136`, `:198`.
- **Destination:** a CLIProxyAPI hub the user configures and the providers' usage endpoints with
  that hub's accounts; `raw.githubusercontent.com` (`BerriAI/litellm`), falling back to
  `api.github.com`; `api2.cursor.sh` for Cursor's usage history.
- **Trigger:** usage-limit sources only when the user adds one (`usageLimitSources` setting);
  the price table when a usage report is read (the Usage screen) or Wrapped is opened
  (`apps/server/src/wrapped/WrappedService.ts:178`) and the saved copy is over a day old
  (`apps/server/src/usage/UsageService.ts:103`, `:685`; no background timer), and sooner when
  the user refreshes the Usage screen
  (`packages/client-runtime/src/state/usage.ts:101`, `apps/server/src/ws.ts:4478`) or a usage
  report meets a model the table doesn't list (`apps/server/src/usage/UsageService.ts:2266`), at
  least a minute apart (`:105`); opening the Usage screen or Wrapped, for each Cursor instance with
  usage access allowed. Wrapped loads nothing until someone opens it.
- **Data sent:** the hub's account tokens to their providers; a plain GET for the price table;
  the Cursor API key, in exchange for a token that pages the account's billed usage events and
  team membership.
- **User's control:** the usage-limit sources setting; opening usage reports or Wrapped; each
  provider's usage access.
- **Category:** user-requested service.
- **Risk:** low: only usage-limit sources the user adds, and the Usage screen or Wrapped they open,
  send account tokens; the price table is a plain GET.
- **Recommendation:** keep.

#### C6. ACP agent registry

- **Component:** `packages/provider-acp-registry`, web, mobile.
- **Code:** `packages/provider-acp-registry/src/server/AcpRegistrySupport.ts:53`, `:1023`;
  refreshed at `packages/provider-acp-registry/src/server/driver.ts:889`, `:1008` (index kept
  15 minutes, `:79`; reached from each enabled provider's status refresh,
  `packages/provider-core/src/server/managedProvider.ts:255`); agent icons
  fetched by the clients at `apps/web/src/components/settings/AcpRegistryIcon.tsx:54`,
  `apps/web/src/components/chat/ProviderInstanceIcon.tsx:84`,
  `apps/mobile/src/components/ProviderIcon.tsx:42`, `:59`.
- **Destination:** `cdn.agentclientprotocol.com`, then the download URLs the registry lists for
  the chosen agent (npm, PyPI via `uvx`, or binaries).
- **Trigger:** adding, probing or installing an agent from the ACP registry; rendering a
  registry agent's icon in a client; while a registry agent is configured and enabled (none is
  by default), each provider status check (every 5 minutes by default) re-fetches the registry
  index once it is over 15 minutes old: at server start, on settings changes and user refreshes,
  and on the 5-minute check only while a client is in the foreground (as in C4); the provider
  update checks setting does not stop it.
- **Data sent:** plain GETs.
- **User's control:** removing or disabling registry agents.
- **Category:** user-requested service.
- **Risk:** low; the registry decides what is downloaded for the agent the user picks.
- **Recommendation:** keep.

#### C7. Source control and issue trackers

- **Component:** `packages/source-control-*`, `packages/issue-tracker-*`, server.
- **Code:** `packages/source-control-github/src/server/GitHubRest.ts`,
  `packages/source-control-github/src/server/gitHubMediaFetch.ts`,
  `packages/source-control-github/src/server/gitHubPullRequestEvents.ts`,
  `packages/source-control-bitbucket/src/server/BitbucketApi.ts`,
  `packages/source-control-bitbucket-data-center/src/server/BitbucketDataCenterApi.ts` (GEN-238: only
  the company server whose address the user enters, with the token they enter; a redirect
  is followed only for a read that stays in that server's REST API),
  `packages/source-control-gitcafe/src/server/GitCafeApi.ts`,
  `packages/source-control-tanstack-source/src/server/TanStackSourceApi.ts`,
  `packages/source-control-cursor-origin/src/server/OriginCli.ts:31`,
  `packages/source-control-forgejo/src/server/ForgejoCli.ts`, GitLab and Azure DevOps through their
  CLIs, `packages/issue-tracker-linear/src/server/LinearApi.ts:57`,
  `packages/issue-tracker-linear/src/server/LinearImport.ts` (reads a project's tickets when its
  owner brings them over, and their files from `uploads.linear.app`, following that host's
  redirects without the key),
  `packages/issue-tracker-jira/src/server/JiraApi.ts`. Automatic fetch:
  `apps/server/src/vcs/VcsStatusBroadcaster.ts:887`, `:913`,
  `apps/server/src/vcs/GitVcsDriverCore.ts:3151`, `:1919` (`git fetch`), interval from
  `apps/server/src/vcs/VcsAutomaticFetchInterval.ts:21`, default
  `packages/contracts/src/settings.ts:1162` (30 s) and
  `packages/shared/src/backgroundActivitySettings.ts:26`, `:37`, `:48` (15 s, 30 s, off by profile).
  Auto-pull: `apps/server/src/serverRuntimeStartup.ts:157` (`autoPullProjects`), `:190` (pull),
  `:547` (at startup and on each fetch interval); default off
  (`packages/contracts/src/settings.ts:1517`). Storage cleanup's hourly sweep
  `apps/server/src/storageCleanup.ts:2400`, `:1860` (`git ls-remote`), `:1881` (fetch), `:1920`,
  `:1943` (`branchPullRequest` for the on-merge rule); its worktree rules default off
  (`packages/contracts/src/settings.ts:1414`–`:1420`; gate
  `apps/server/src/storageCleanup.ts:129`).
  Automatic pull request lookups: `apps/server/src/orchestration-v2/ThreadPullRequestService.ts:612`
  (backfill at start), `:617` (every minute while a client is in the foreground,
  `apps/server/src/background/BackgroundPolicy.ts:114`), `ThreadPullRequestService.ts:337`
  (`git.branchPullRequest` for each unsettled thread, reaching `provider.listChangeRequests` at
  `apps/server/src/git/GitManager.ts:2470`, `:2505`);
  `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:983` (re-reads linked pull requests
  every minute); current-branch lookup in each remote status refresh
  `apps/server/src/git/GitManager.ts:1910`, `:1814` (`lookupStatusPr`), cached `:306` (60 s with an
  open pull request), `:307` (5 minutes otherwise, closed and merged included, `:1759`), `:1827` (a
  turn's refresh clears the "no pull request" result), refreshed after each run by
  `apps/server/src/orchestration-v2/RunFinalizationService.ts:196` through
  `apps/server/src/vcs/VcsStatusBroadcaster.ts:857`, `:870`; forge discovery
  `apps/server/src/ws.ts:2891`, `apps/server/src/sourceControl/SourceControlDiscovery.ts:140`
  (uncached: the 10 s cache at `:86` covers only the login-shell `PATH` re-read; the probes run on
  every request), `apps/server/src/sourceControl/SourceControlProviderRegistry.ts:370`: `gh auth
  status` (`packages/source-control-github/src/server/GitHubSourceControlProvider.ts:209`) and `GET
  api.github.com/user` with a saved token, the app sign-in or `GH_TOKEN`/`GITHUB_TOKEN` (`:219`,
  `:268`, `:281`), `glab auth status`
  (`packages/source-control-gitlab/src/server/GitLabSourceControlProvider.ts:150`), `az --version`
  (`az version --output yaml` since #15) and `az account show`
  (`packages/source-control-azure-devops/src/server/AzureDevOpsSourceControlProvider.ts:53`, `:54`),
  the Forgejo CLI's probes, Bitbucket's `probeAuth`
  (`packages/source-control-bitbucket/src/server/BitbucketSourceControlProvider.ts:224`), TanStack
  Source's `src auth status` and `GET /api/v1/user` to `source.tanstack.com` (only with
  `T3CODE_FEATURE_FLAGS=tanstack_source`, off by default, `packages/shared/src/FeatureFlags.ts:17`,
  `apps/server/src/sourceControl/builtInDrivers.ts:32`) with a saved token or `SRC_TOKEN`
  (`packages/source-control-tanstack-source/src/server/TanStackSourceSourceControlProvider.ts:74`,
  `:79`, `:169`;
  `packages/source-control-tanstack-source/src/server/TanStackSourceCredentials.ts:103`), Cursor
  Origin's `origin auth status --json` and, when signed in, `/v1/origin/namespaces` on
  `api.cursor.com`
  (`packages/source-control-cursor-origin/src/server/OriginSourceControlProvider.ts:28`,
  `packages/source-control-cursor-origin/src/server/OriginCli.ts:512`), and GitCafe's `cafe auth
  status --json` with a saved token or `CAFE_TOKEN`
  (`packages/source-control-gitcafe/src/server/GitCafeSourceControlProvider.ts:73`,
  `packages/source-control-gitcafe/src/server/GitCafeCredentials.ts:99`); triggered on mobile for
  the selected thread (`apps/mobile/src/state/use-selected-thread-git-state.ts:27`), the Add project
  screen (`apps/mobile/src/features/projects/AddProjectScreen.tsx:623`) and the source control
  settings screens
  (`apps/mobile/src/features/settings/SettingsSourceControlDetailRouteScreens.tsx:93`,
  `apps/mobile/src/features/settings/components/SourceControlProvidersSection.tsx:116`), and on web
  by hovering or opening Source control settings
  (`apps/web/src/components/settings/useSettingsSectionPrefetch.ts:26`,
  `apps/web/src/components/settings/SourceControlSettings.tsx:469`), the command palette
  (`apps/web/src/components/CommandPalette.tsx:799`) and the Git actions row of a thread's details
  panel, which mounts the publish dialog's discovery query whether or not the dialog is open
  (`apps/web/src/components/GitActionsControl.tsx:463`, `:1995`; visible by default,
  `apps/web/src/components/chat/threadDetailsItems.ts:11`); thread settlement sweep
  `apps/server/src/orchestration-v2/ThreadSettlementService.ts:966` (every minute, started at
  `apps/server/src/server.ts:691`, no client check), reading the forge at
  `ThreadSettlementService.ts:609`, `:633`, `:661`, `:676`; on by default through
  `sidebarAutoSettleOnMerge` and `sidebarAutoSettleAfterDays`
  (`packages/contracts/src/settings.ts:1600`, `:1559`), branches without a pull request paced by
  `apps/server/src/orchestration-v2/noPullRequestRechecks.ts:1`, `:4`;
  `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:51`, `:52`, `:55` (quiet and closed
  pull requests).
- **Destination:** the forge or tracker the user signed in to (GitHub, GitLab, Bitbucket, Azure
  DevOps at `dev.azure.com` or an organization's older `<org>.visualstudio.com`, Forgejo or Gitea, GitCafe, TanStack Source, Cursor Origin, Linear, Jira), or whose
  credentials the environment already holds: the GitHub driver also uses `GH_TOKEN`, `GITHUB_TOKEN`,
  `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` and the `gh` login
  (`packages/source-control-github/src/server/GitHubCredentials.ts:139`, `:141`); GitLab goes
  through `glab`'s login or `GITLAB_TOKEN`/`GITLAB_ACCESS_TOKEN`/`OAUTH_TOKEN`, probing every host
  it has one for (`packages/source-control-gitlab/src/server/GitLabCli.ts:503`,
  `packages/source-control-gitlab/src/server/GitLabSourceControlProvider.ts:150`); TanStack Source
  (when its flag is on), Cursor Origin and GitCafe use `SRC_TOKEN`, `CAFE_TOKEN` and the `src`,
  `origin` and `cafe` logins; Bitbucket uses a saved token, `T3CODE_BITBUCKET_ACCESS_TOKEN`, or
  `T3CODE_BITBUCKET_EMAIL` with `T3CODE_BITBUCKET_API_TOKEN`, against `api.bitbucket.org` or
  `T3CODE_BITBUCKET_API_BASE_URL`
  (`packages/source-control-bitbucket/src/server/BitbucketApi.ts:44`, `:51`); Forgejo or Gitea and
  Azure DevOps work only through `fj`, `gt` and `az` logins made outside the app
  (`packages/source-control-forgejo/src/server/ForgejoSourceControlProvider.ts:153`,
  `packages/source-control-azure-devops/src/server/AzureDevOpsSourceControlProvider.ts:54`); the
  GitHub app sign-in exists only with the `github_app_client_id` feature flag and names upstream's
  "T3 Code for GitHub" app (`packages/source-control-github/src/server/GitHubAppSignIn.ts:105`);
  each open project's git remote; the hosts a repository's `.gitmodules` names, for submodule
  clones; and, where `git-lfs` is installed, the Git LFS endpoint the remote or a committed
  `.lfsconfig` names, for LFS objects on clones and worktree checkouts (the app sets no
  `GIT_LFS_SKIP_SMUDGE`; it expects LFS downloads,
  `apps/server/src/sourceControl/SourceControlRepositoryService.ts:391`; `.lfsconfig` handling per
  git-lfs's documentation).
- **Trigger:** the user's repository, pull request and issue actions; watched pull requests poll for
  events; `git fetch` of the current branch's upstream every 30 seconds while a client has the
  project open, on by default; with auto-pull on (off by default, globally or per project), each
  auto-pull project's remote is fetched and pulled at startup and on each fetch interval, whether or
  not a client has it open; while the server holds credentials for a project's forge, it looks up
  the pull request for each unsettled thread's branch at startup and every minute while a client is
  in the foreground, and re-reads linked pull requests of unsettled threads every minute, with or
  without a client (`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:983`); each remote
  status refresh (on opening a project, on each fetch interval, and after each agent turn on a
  thread's branch) also asks the forge for the current branch's pull request, so turning automatic
  fetch off still leaves the lookup on opening and after turns. Caches cut the real rate: a branch
  with no open pull request is asked at most every 5 minutes in the background, and again after each
  agent turn on that branch (closed and merged results count as no open pull request); linked pull
  requests idle for 30 minutes are read every 5, and merged ones or ones closed over a day ago not
  at all. The thread settlement sweep reads the forge every minute with no client connected, for
  threads it may settle (on by default through the auto-settle settings), checking branches that had
  no pull request at most 4 per sweep, each at least 30 minutes apart. With a worktree cleanup rule
  on (off by default), the hourly storage cleanup contacts each project's remote for worktrees not
  already due for removal and, for the on-merge rule, asks the forge for the branch's pull request.
  With the beta workflows setting on (off by default, `packages/contracts/src/settings.ts:1590`),
  workflow files in the V3 Studio home that trigger on opened issues or pull requests, or wait on a pull
  request, have the server read the forge or tracker about once a minute from a 15-second sweep,
  client connected or not (`apps/server/src/workflows/WorkflowEngine.ts:86`, `:91`, `:514`, `:618`,
  `:900`, `:1350`). Forge discovery runs each installed forge CLI's version and auth status (`gh`,
  `glab`, `az`, the Forgejo CLI `fj` or `gt`, `origin`, `cafe`, and `src` when TanStack Source's
  flag is on; a `gt` on the `PATH` may be another program, such as Graphite's CLI, and is started
  with `gt version` to tell them apart,
  `packages/source-control-forgejo/src/server/ForgejoSourceControlProvider.ts:80`,
  `packages/source-control-core/src/server/discovery.ts:343`; only a CLI on the `PATH` is started,
  `packages/source-control-core/src/server/discovery.ts:327`), Cursor Origin's API check and, with
  the flag, TanStack Source's, with a Bitbucket token saved or in `T3CODE_BITBUCKET_*`, `GET /user`
  on Bitbucket's API (`packages/source-control-bitbucket/src/server/BitbucketApi.ts:1056`), and,
  with a saved token, the app sign-in or `GH_TOKEN`/`GITHUB_TOKEN`, `GET api.github.com/user`, on
  every request with no server-side cache: whenever the mobile app opens a thread, the Add project
  screen or its source control settings, and on web when the user hovers or opens Source control
  settings or the command palette's remote browser, and whenever a thread's details panel shows its
  Git actions row (on by default), with the publish dialog open or not. Azure DevOps is always
  registered (`apps/server/src/sourceControl/sourceControlDefinitions.ts:23`; only TanStack Source
  is flagged, `apps/server/src/sourceControl/builtInDrivers.ts:26`), so wherever `az` is installed
  each discovery run starts `az --version` (`az version` since #15) and `az account show`, Azure
  login or Azure DevOps remote or not; GitLab is registered the same way, so wherever `glab` is
  installed each run starts `glab --version` and `glab auth status`, then `auth status --all` or
  `--hostname` when signed out
  (`packages/source-control-gitlab/src/server/GitLabSourceControlProvider.ts:146`, `:150`, `:153`).
  The GitLab and Azure DevOps drivers run `glab` and `az` for a project's pull requests
  (`packages/source-control-gitlab/src/server/GitLabCli.ts:559`,
  `packages/source-control-azure-devops/src/server/AzureDevOpsCli.ts:573`), including the background
  lookups and the settlement sweep with no client connected. Wherever `gh` is installed, the GitHub
  driver runs `gh config get http_unix_socket` when the server builds its source control services at
  start, login or not (`packages/source-control-github/src/server/GitHubHttpClient.ts:20`, wired at
  `packages/source-control-github/src/server/driver.ts:28`), `gh auth status` on discovery
  (`packages/source-control-github/src/server/GitHubSourceControlProvider.ts:209`) and `gh auth
  token` for its credential (`packages/source-control-github/src/server/GitHubCredentials.ts:168`).
  The app's git commands use the user's own git credential helper, which may be `gh auth
  git-credential`, whenever the remote asks for credentials; the background fetch's environment
  turns off prompts and leaves git's credential helper in place
  (`apps/server/src/vcs/GitVcsDriverCore.ts:153`, `:1919`). The forge CLIs' own telemetry has
  been checked, and the server turns off `gh`'s ([Telemetry](#telemetry-removed-under-gen-4),
  `docs/user/telemetry.md`), and their update checks under [U3](#u3-provider-version-checks);
  anything else these CLIs send by themselves is outside this audit (see Limits). On web, hovering
  a pull request or issue link in rendered
  Markdown fetches it from the forge for a preview card
  (`apps/web/src/components/ChatMarkdown.tsx:1628`,
  `apps/web/src/components/pullRequest/PullRequestLinkPreview.tsx:63`,
  `apps/web/src/components/issue/IssueLinkPreview.tsx:31`). On web, a sidebar row or thread details
  panel showing a thread with linked issues reads each issue from its tracker with the user's
  credentials, at most once per 30 seconds per issue on the server; a link is made by the user or by
  an agent's `link_issue` tool (`apps/web/src/components/sidebar/SidebarThreadRow.tsx:1291`,
  `apps/web/src/components/chat/ThreadDetailsIssueRows.tsx:45`, `apps/web/src/state/issues.ts:50`,
  `apps/server/src/ws.ts:1985`, `apps/server/src/issue/IssueService.ts:66`, `:640`,
  `apps/server/src/mcp/toolkits/issues/tools.ts:351`). Creating a worktree for a thread or a pull
  request in a repository with submodules runs `git submodule init` and `git submodule update --init
  --recursive` by default, cloning every submodule from the URLs its `.gitmodules` names with the
  user's git credentials (`apps/server/src/vcs/GitVcsDriverCore.ts:6949`, `:7002`, `:7149`, from
  `apps/server/src/git/GitManager.ts:1108`, `:4369`; default `recursive` at
  `packages/contracts/src/t3ProjectFile.ts:161`).
- **Data sent:** the user's credentials and the repository, PR and issue data they act on; the
  user's git credentials for the remote on each fetch that needs them.
- **User's control:** signing in, watching, acting; the background activity profile or the
  automatic git fetch interval; the auto-pull settings; the storage cleanup settings; the
  auto-settle settings; the workflows setting and workflow files; the worktree submodules setting
  or `t3.json`
  (`apps/web/src/components/settings/ProjectDefaultsSettings.tsx:557`); uninstalling a forge CLI
  stops the app starting it.
- **Category:** user-requested service.
- **Risk:** low: besides what the user asks for, the server talks to forges in the background with
  credentials the user may never have given the app (`GH_TOKEN`, `GITHUB_TOKEN`, the enterprise and
  GitLab tokens, `CAFE_TOKEN`, `SRC_TOKEN` when TanStack Source's flag is on, and the `gh`, `glab`,
  `fj`, `gt`, `az`, `origin`, `cafe` and `src` logins), including a settlement sweep and linked pull
  request re-reads every minute with no client connected; and it starts whichever forge CLIs are
  installed on every discovery run, whether or not a project uses that forge.
- **Recommendation:** keep.

#### C8. Speech

- **Component:** server, desktop (`native/apple-speech`), mobile (iOS and Android voice input),
  `packages/audio-cpp` (local read-aloud voices).
- **Code:** transcription: `apps/server/src/speech/CloudSpeech.ts:134` to `:137`, `:149`
  (OpenRouter's transcription model list); read aloud (GEN-54): `:416`, `:420` (ElevenLabs' models
  and voices), `:574` (ElevenLabs' speech), `:441`, `:504` (xAI's voices and speech), `:464`, `:539`
  (OpenRouter's speech models and speech); OpenRouter sign-in:
  `apps/server/src/speech/OpenRouterSignIn.ts:20`, `:21`; local voices:
  `packages/audio-cpp/src/runtime.ts:28`, `:89` (the audio.cpp runtime and its eSpeak data),
  `apps/server/src/speech/LocalSpeechSynthesis.ts:108`, `:135`, `:1229` (voices, voice clips and
  the word timing model);
  `apps/server/src/speech/SpeechModelStore.ts:312`; transcript cleanup tagger (GEN-98):
  `apps/server/src/speech/cleanup/CleanupTagger.ts:29`, `:108`, used from
  `apps/server/src/speech/SpeechService.ts:614`; `native/apple-speech/AppleSpeechEngine.swift`;
  `apps/mobile/modules/t3-voice-transcription/android/build.gradle:21` (ML Kit GenAI speech
  recognition) and
  `apps/mobile/modules/t3-voice-transcription/android/src/main/java/expo/modules/t3voicetranscription/GoogleVoiceTranscriber.kt:77`
  (model download).
- **Destination:** `api.openai.com`, `api.x.ai`, `openrouter.ai` or `api.elevenlabs.io` for cloud
  transcription; `api.x.ai`, `openrouter.ai` or `api.elevenlabs.io` for read aloud; `openrouter.ai`
  for signing in with OpenRouter (its `/auth` page in the user's browser, then `/api/v1/auth/keys`
  from the server); `huggingface.co` for local transcription models and local read-aloud models,
  voices and the word timing model (Meta's MMS forced aligner, 205 MB); GitHub releases
  (`github.com/pingdotgg/audio.cpp/releases`, upstream's build of audio.cpp, which GitHub serves
  from its release-asset host) for the audio.cpp runtime for the host's platform, its eSpeak data and
  voice clips; GitHub releases (`github.com/anomalyco/hex/releases`, Hex's cleanup tagger 3, served
  from GitHub's release-asset host) for the transcript cleanup tagger, one 26,975,342-byte zip pinned
  by SHA-256 `e8e468e3e36b45a0c62f6aab136a49ecb0de451e43690f02bffe5303140c42ce`. Every local file is pinned by size and SHA-256 and checked before use; Google Play services for the ML Kit model on
  Android; Apple, for the on-device speech model's assets on macOS and iOS
  (`native/apple-speech/AppleSpeechEngine.swift:54`,
  `apps/mobile/modules/t3-voice-transcription/ios/AppleSpeechEngine.swift`). Transcription itself
  runs on device with Apple's `SpeechAnalyzer`; ML Kit logs its own usage to Google, and Google
  documents no switch for it; GEN-14 (#15) lists it in `docs/user/telemetry.md`. By Google's ML Kit
  data disclosure for Android (last modified 14 May 2025), every ML Kit feature sends device
  information (manufacturer, model, OS version and build, ML accelerators), the app's package name
  and version, a per-installation identifier, performance metrics such as latency, the API
  configuration, input and output sizes, the feature version, event types and error codes; GenAI
  features such as `genai-speech-recognition` add user or device identifiers and the configured
  languages. It lists no audio or transcript. ML Kit's loggers (common, vision, barcode scanning
  and GenAI speech) hand it to Firebase datatransport in the app's own process, whose CCT backend
  posts it to `firebaselogging.googleapis.com`; GEN-16's Android check (#30) saw the QR scanner's
  log go there. Since GEN-35, `apps/mobile/plugins/withAndroidNoDatatransportUpload.cjs` removes
  datatransport's `TransportBackendDiscovery` service, whose meta-data names its backends, from
  the merged manifest. datatransport 3.1.9, the version the APK links, then finds no backend: it
  drops each event as it is logged and deletes any batch an earlier install stored, unsent
  (`DefaultScheduler.schedule`, `Uploader.logAndUpdateState`). ML Kit logs with `Transport.send`,
  which ignores that result, so scanning and transcription carry on. GEN-16's check, run on this
  change (Fork CI run 47539311183), logged "Transport backend 'cct' is not registered" for 20
  events in the app's process, four as the scanner opened; the app paired and reached no host. The
  removal covers every datatransport user in the app, and `.github/workflows/android-apk.yml`
  fails a build whose APK still registers a backend. Not covered: a later ML Kit or datatransport release that uploads another way (a
  backend found elsewhere, or a client of its own), and what Google Play services logs on its own.
  Voice input wasn't observed, since its model doesn't run on the emulator.
- **Trigger:** the user picks a cloud speech provider with a key, downloads a local model, or uses
  voice input on Android. The first transcript from a local model that the server knows is English, with Remove filler
  words on (on by default, `packages/contracts/src/settings.ts:643`), starts the cleanup tagger's
  download: an English-only model, English picked as the speech language, a model that can't
  detect languages and falls back to English, or translation to English (`SpeechService.ts:623`, `:791`, `:994`). English a multilingual model detects on its
  own under the default Automatic language doesn't start it, since the server passes no language
  then (`effectiveSpeechLanguage`, `packages/shared/src/speech.ts:110`). The download runs
  in the background; that transcript and any before the tagger is installed keep the word-list
  filler removal. A failed download is retried no sooner than 10 minutes later. The tagger and
  `onnxruntime-node`, which runs it, work on the machine; the package and its prebuilt
  bindings install from npm like any dependency (the desktop build keeps only the target system
  and CPU's, and the Windows ones include DirectML), and its install script, which would download
  NVIDIA's CUDA provider libraries from NuGet on Linux x64, is off (`pnpm-workspace.yaml`). Read aloud is off by default (`DEFAULT_READ_ALOUD_SETTINGS`,
  `packages/contracts/src/readAloud.ts`). With xAI, OpenRouter or ElevenLabs picked, reading a
  message sends its text to that provider; opening their read-aloud settings lists xAI's and
  ElevenLabs' models and voices with the saved key, and OpenRouter's speech models without one.
  Nothing downloads for local voices until the user picks a local voice and presses its Download
  (`apps/web/src/components/settings/ReadAloudSettingsSection.tsx:120`,
  `apps/mobile/src/features/settings/ReadAloudSection.tsx:186`; the word timing model has a
  Download of its own, `ReadAloudSettingsSection.tsx:288`), or points Use existing at a model file
  of their own (`ReadAloudSettingsSection.tsx:389`, `apps/server/src/speech/http.ts:279`); the
  server then fetches the runtime once, then the files that model lacks (for Use existing, the
  runtime and whatever of the model's voices, voice clips and eSpeak data, Kokoro's for one, isn't
  in place yet, `apps/server/src/speech/LocalSpeechSynthesis.ts:1665`). Signing in with OpenRouter starts only from its Sign in button; opening OpenRouter's speech settings has the server fetch OpenRouter's
  public transcription catalog, cached 10 minutes, with or without a saved key
  (`apps/web/src/components/settings/CloudVoiceConfiguration.tsx:182`,
  `apps/mobile/src/features/settings/CloudVoiceSection.tsx:197`,
  `apps/server/src/speech/http.ts:121`, `apps/server/src/speech/CloudSpeech.ts:149`). With Clean up
  transcripts on (web, off by default, kept in the browser's local storage;
  `apps/web/src/components/settings/VoiceSettingsPanel.tsx:1901`,
  `apps/web/src/speech/voiceConsent.ts:125`), each transcript is sent through the server to the
  cleanup model, which follows the text generation model unless one is set
  ([C4](#c4-model-providers); `apps/web/src/speech/voiceInputSession.ts:214`,
  `apps/server/src/speech/http.ts:252`, `apps/server/src/speech/postProcessing.ts:44`,
  `packages/shared/src/serverSettings.ts:166`), even when transcription ran on device.
- **Data sent:** voice audio to the cloud provider; the text being read aloud (code blocks
  skipped by default) to the read-aloud provider, with the user's key (ElevenLabs' `xi-api-key`
  header, a bearer token for xAI and OpenRouter); plain GETs for models, voices and the runtime;
  OpenRouter's sign-in puts in the address it opens a PKCE challenge, a callback address when the
  client has one, and a name for the new key, "V3 Studio (<environment>)", where the environment is
  its name in Settings or else the machine's name (`apps/server/src/speech/http.ts:320`), then
  sends the code and verifier and saves the key it returns like a pasted one; for the cleanup
  tagger, a plain GET of the pinned zip, with nothing about the user, their audio or transcripts;
  with transcript cleanup on,
  the transcript and nearby draft text (never audio) to the cleanup model's provider.
- **User's control:** the speech settings; the Read aloud setting (off by default), its provider
  and each local model's Download and Delete; Remove filler words (with it off, the cleanup tagger
  never downloads); the Clean up transcripts switch and the cleanup model.
- **Category:** user-requested service.
- **Risk:** low: beyond the choice of provider, a local voice runs a native library downloaded
  from upstream's GitHub releases, pinned by SHA-256; the cleanup tagger is a model file from a
  third party's GitHub release, pinned by size and SHA-256, fetched without the user asking.
- **Recommendation:** keep (the owner brought read aloud, its cloud providers and OpenRouter's
  sign-in in under GEN-54, and kept the cleanup tagger's download under GEN-98).

#### C9. Preview browser

- **Component:** server, desktop, mobile, `packages/shared`.
- **Code:** `apps/server/src/preview/PreviewBrowser.ts:89`; address-bar search templates
  `packages/shared/src/preview.ts:103`; `v3studio browser setup` (`apps/server/src/cli/browser.ts:114`)
  runs `apt-get update` and `apt-get install` (`:226`, `:233`, `:243`); page loads through the
  server's headless browser (`apps/server/src/preview/ServerBrowser.ts:2473`) or the desktop
  app's Electron session (`apps/desktop/src/preview/Manager.ts:2262`), opened by the user or by
  an agent's `preview_open` and `preview_navigate` tools
  (`apps/server/src/mcp/toolkits/preview/tools.ts:78`, `:105`); a new tab defaults to the user's
  browser profile (`packages/contracts/src/previewAutomation.ts:20`); agents get the browser
  tools unless agent browser access is off (`packages/contracts/src/settings.ts:1487`, per
  project `:1514`, applied at `apps/server/src/orchestration-v2/ProviderSessionManager.ts:573`);
  the mobile app's preview webview
  (`apps/mobile/src/features/browser/LocalPreviewRouteScreen.tsx:108`, address bar `:65`,
  `:101`), which sends only loopback through the environment's tunnel
  (`apps/mobile/modules/t3-preview-tunnel/android/src/main/java/expo/modules/t3previewtunnel/T3TunnelWebView.kt:150`,
  `apps/mobile/modules/t3-preview-tunnel/ios/T3TunnelWebView.swift:277`).
  A project's dispatcher (GEN-324) gets part of the browser tools for the server's browser, in a
  profile of its project's own; all its traffic goes through a proxy that dials only public https
  hosts the owner hasn't refused, and each page must be of a site the owner opened to it
  (`apps/server/src/preview/DispatcherBrowser.ts`).
- **Destination:** `storage.googleapis.com` (Chrome for Testing); the search engine the user
  picks (DuckDuckGo, Google, Bing, Brave, Kagi, Ecosia or a custom URL); the distribution's
  package mirrors, when the user runs `v3studio browser setup`; any site the user or an agent opens;
  Chromium's network location service (Google's, from Electron's defaults; not observed) when a
  site in the desktop preview asks for the user's location and the user allows it.
- **Trigger:** the user presses Download in Settings → Browser or on a server preview, or turns on
  "Download the headless browser when needed" (`allowHeadlessBrowserDownload`, default off since
  #10), after which the first server preview or `html_preview` (O7) that needs a headless
  browser downloads it (`apps/server/src/preview/PreviewBrowser.ts`); until then `html_preview` and server
  previews stop with a message naming the download's size and host, which agents get as a tool
  error and a server preview shows with a Download button, and `html_render` publishes the page
  without measuring its height (`apps/server/src/htmlRender/HtmlRender.ts`); a search typed in the preview browser's address
  bar; the user's navigation, or an agent's `preview_open` or `preview_navigate`; a site's
  location request in the desktop preview, which #10 refuses without asking unless "Let
  preview sites ask for your location" is on (`browserLocationRequestsEnabled`, default off,
  `apps/desktop/src/preview/BrowserSession.ts`), and then only after the user allows that site.
- **Data sent:** a plain GET (the archive is checked against a pinned SHA-256,
  `apps/server/src/preview/PreviewBrowser.ts:260`); the search text to the chosen engine; page
  requests from the server's or the desktop's IP, with the chosen profile's cookies and saved
  sessions, or from the phone's IP in the mobile webview.
- **User's control:** using previews, or an agent's HTML render or preview tools; the headless
  browser's Download button and its download setting (default off); the agent browser access
  setting (global and per project, default on); a project's dispatcher setting and its list of
  sites; the search engine setting; the profile a tab uses; the location request setting (default off) and each site's prompt.
- **Category:** user-requested service.
- **Risk:** low: an agent's page loads go out with the user's browser sessions by default.
- **Recommendation:** keep.

#### C10. Device hosts

- **Component:** server.
- **Code:** `apps/server/src/device/ExpoApi.ts:26`, `apps/server/src/device/EasDeviceHost.ts:846`,
  `apps/server/src/device/SshDeviceHost.ts`, `apps/server/src/device/SimlockDeviceHost.ts`; device
  tools installed with `npm install` (`apps/server/src/device/DeviceToolchain.ts:15`, `:17`,
  `:104`, `:128`; versions in `apps/server/src/device/deviceToolVersions.json`; on SSH hosts
  `apps/server/src/device/sshDeviceScript.ts:111`, `:124`).
- **Destination:** `api.expo.dev` (EAS), or the user's own SSH and device hosts;
  `registry.npmjs.org` for `agent-device@0.21.41` and `expo-device-hub@0.26.1`, locally or on
  the SSH host. A hub set to WebRTC transport (V3 Studio doesn't choose it for hubs it launches) would
  use `expo-device-hub`'s default STUN servers, `stun.l.google.com`, for the hub and the viewing
  client (`packages/client-runtime/src/device/stream.ts:946`).
- **Trigger:** the user opens a device on that host (Devices, a Labs feature); the tools install
  on first use of each version.
- **Data sent:** the user's Expo credentials and device requests; package downloads.
- **User's control:** using devices.
- **Category:** user-requested service.
- **Risk:** low. The installs run without `--ignore-scripts`; neither package has install scripts
  of its own, but `expo-device-hub` depends on `sharp` and `node-datachannel`, whose install
  scripts run and were not audited.
- **Recommendation:** keep.

#### C11. Open VSX theme search

- **Component:** web.
- **Code:** `packages/shared/src/openVsxThemes.ts:20`, `:297`, used by `apps/web/src/components/settings/ThemeSearchSection.tsx`.
- **Destination:** `open-vsx.org`.
- **Trigger:** the user searches for or installs an editor theme.
- **Data sent:** the search text and the extension name.
- **User's control:** using theme search.
- **Category:** user-requested service.
- **Risk:** none: the user's own search for a theme.
- **Recommendation:** keep.

#### C12. Peers, remote environments, Tailscale and SSH

- **Component:** server, clients, `packages/ssh`, `packages/tailscale`.
- **Code:** `apps/server/src/peer/`, `packages/ssh/src/tunnel.ts`,
  `packages/tailscale/src/tailscale.ts`.
- **Destination:** the user's own machines and their Tailscale network. The runtime an SSH
  host downloads when it has none is [U7](#u7-ssh-host-runtime-download).
- **Trigger:** the user adds or uses them.
- **Data sent:** the user's own sessions.
- **User's control:** adding and removing them.
- **Category:** user-requested service.
- **Risk:** none: traffic stays on the user's own machines and network. `tailscale serve
  --https` (`packages/tailscale/src/tailscale.ts:483`) needs HTTPS certificates, which by
  Tailscale's documentation puts the machine and tailnet names in public certificate
  transparency logs; that is Tailscale's behaviour, not observed here.
- **Recommendation:** keep.

#### C13. OTLP export to a user's collector

- **Component:** server, desktop.
- **Code:** `apps/server/src/observability/Observability.ts:59`, `:91`;
  `apps/desktop/src/app/DesktopObservability.ts:386`;
  `apps/desktop/src/app/DesktopConfig.ts:48`;
  `apps/web/src/components/settings/TelemetryExportSettings.tsx`; the endpoint check
  `apps/server/src/observability/OtlpEndpointCheck.ts:62`, routed at `apps/server/src/ws.ts:2907`.
- **Destination:** OTLP endpoints the user sets (`T3CODE_OTLP_*`, `OTEL_EXPORTER_OTLP_*`, or
  Settings); no default.
- **Trigger:** off until the user sets an endpoint; opening Diagnostics settings in the web client
  makes the server POST an empty export to each endpoint in use or saved
  (`apps/web/src/components/settings/TelemetryExportSettings.tsx:130`, `:164`, mounted from
  `apps/web/src/components/settings/DiagnosticsSettings.tsx:1384`), and the Test button does the
  same for a typed URL (`TelemetryExportSettings.tsx:264`); saved headers go only when the URL is
  the one the server is exporting to.
- **Data sent:** the app's traces, metrics and logs, which can hold paths and other local
  detail.
- **User's control:** the endpoint settings and variables.
- **Category:** user-requested service.
- **Risk:** none: the destination is the user's.
- **Recommendation:** keep.

#### C14. Managed provider installs

- **Component:** server.
- **Code:** `apps/server/src/provider/CodexInstallation.ts:41`, `:83` (Codex packages from
  GitHub); `apps/server/src/provider/AntigravityInstallation.ts` with
  `apps/server/src/provider/antigravityCliRelease.ts:4`, `:43` (Antigravity from Google); the
  Update provider action (`apps/server/src/ws.ts:2709`,
  `apps/server/src/provider/providerMaintenanceRunner.ts:442`) for other providers runs bun,
  pnpm, yarn, npm, Homebrew, mise, Vite+ or Volta
  (`packages/provider-core/src/server/maintenanceResolver.ts:1018`, `:1038`, `:1052`, `:1078`,
  `:1161`, `:801`, `:995`, `:1063`) or the vendor's updater, such as
  `opencode upgrade --method curl` (`packages/provider-opencode/src/server/driver.ts:134`); the
  vendor install scripts for Claude, Codex and Antigravity
  (`packages/shared/src/vendorCliInstall.ts:8`, `:14`, `:19`), which the server runs for the
  Welcome page's Set up and an agent's Install in Settings (GEN-54:
  `apps/server/src/provider/VendorCliInstallation.ts:234`, through
  `apps/server/src/provider/providerInstallation.ts:226`, routed at `apps/server/src/ws.ts:3418`;
  `apps/web/src/components/onboarding/WelcomeAgentSetup.tsx:161`,
  `apps/web/src/components/settings/ProviderSetupSection.tsx:134`,
  `apps/web/src/components/settings/CodexSetupSection.tsx:170`; Codex's managed setup downloads
  from GitHub instead), or the Welcome page types into a terminal on the server
  (`apps/web/src/components/onboarding/WelcomePage.tsx:457`).
- **Destination:** `github.com/openai/codex` release downloads; the Antigravity manifest service
  and `storage.googleapis.com`; the package registries and vendor download hosts those
  package managers and updaters use; the `claude.ai`, `chatgpt.com` and `antigravity.google`
  install scripts, and whatever they download.
- **Trigger:** the user installs or updates a provider through V3 Studio (Set up on the Welcome
  page, Install in the agent's settings), or presses Enter on the command the Welcome page types
  in; no
  provider installs or updates on its own. The scripts run with the provider CLIs' update-check
  switches (`PROVIDER_UPDATE_CHECK_OPT_OUTS`, [U3](#u3-provider-version-checks)) in their
  environment, so a CLI they install starts with its own update check off.
- **Data sent:** plain GETs; what the package managers and updaters send by themselves is outside
  this audit (see Limits).
- **User's control:** installing through V3 Studio, or installing the CLI another way.
- **Category:** user-requested service.
- **Risk:** low: the vendors' install scripts are piped to a shell with no checksum, though only
  after the user presses Set up, Install or Enter; the other installs are plain downloads.
- **Recommendation:** keep (the owner brought the vendor installer in under GEN-54).

#### C15. 1Password secret lookups

- **Component:** `packages/secret-provider-onepassword`.
- **Code:** `packages/secret-provider-onepassword/src/server/driver.ts:13` (runs the `op` CLI).
- **Destination:** 1Password, through the user's `op` CLI and its sign-in.
- **Trigger:** a setting or MCP server secret that references a 1Password item. The web client
  offers secret references, and lets the user add a secret provider, only with
  `T3CODE_FEATURE_FLAGS=secret_providers`, off by default (`packages/shared/src/FeatureFlags.ts:16`;
  `apps/web/src/components/chat/SecretRequestCard.tsx:88`); the mobile app offers references from a
  provider already in settings either way
  (`apps/mobile/src/features/threads/SecretRequestCard.tsx:99`), and the server resolves a reference
  already in settings either way.
- **Data sent:** the item reference; 1Password returns the secret.
- **User's control:** using 1Password references.
- **Category:** user-requested service.
- **Risk:** none: the user's own `op` CLI reads items the user references.
- **Recommendation:** keep.

#### C16. MCP event webhooks

- **Component:** server, web.
- **Code:** `apps/server/src/mcp/McpHttpServer.ts:1600` (only an outside client signed in through
  MCP OAuth may subscribe), `:1613`, `:1652` (`McpServer.layerEventWebhooks`);
  `apps/server/src/mcp/McpWebhookTransport.ts:98` (refuses non-public addresses at subscribe),
  `:102` (and at connect), `:13`
  (`T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS` admits private or plain `http:` hosts); events in
  `apps/server/src/milestones/MilestoneEvents.ts:52` and
  `packages/contracts/src/milestones.ts:32`, `:59`, `:113`, `:130`, `:142`; the "Use in another
  app" dialog's links (`apps/web/src/components/mcp/mcpApps.ts:59`, `:71`).
- **Destination:** the webhook URL an outside MCP client registers; public addresses only unless the
  environment variable allows others; `poke.com` and `claude.ai`, which receive the environment's
  MCP URL in the link the user opens from the "Use in another app" dialog, and xAI's Grok Bot app,
  which receives it in the prompt text of a `grokbot://` app link
  (`apps/web/src/components/mcp/mcpApps.ts:100`, opened at
  `apps/web/src/components/mcp/UseInAnotherAppDialog.tsx:712`, `:714`; the desktop app falls back to
  `x.ai/bot`, and the toast offers it on desktop and in a browser); the dialog's other buttons
  (`chatgpt.com/plugins`, `muse.ai`, `app.instinct.com`, `mcpApps.ts:84`, `:126`, `:138`) open plain
  pages that carry nothing, with the MCP URL, or a message containing it, copied to the clipboard
  instead.
- **Trigger:** an outside MCP client the user authorized subscribes to milestone events; nothing
  is sent until one does; the user opens the Poke, Claude or Grok Bot link from the "Use in
  another app" dialog.
- **Data sent:** POSTs with project, thread and run IDs, an actor label (a guest's name for
  guest requests, `apps/server/src/milestones/OrchestrationMilestones.ts:102`), outcomes,
  approval and question kinds, guest share IDs, pull request keys with a free-text summary
  (`pr.watch_wake`), and workflow names, run titles, question text, pause reasons and run-ended
  details; the environment's MCP URL, in the Poke or Claude link or the Grok Bot prompt.
- **User's control:** authorizing or revoking outside MCP clients; not using the "Use in another
  app" dialog.
- **Category:** user-requested service.
- **Risk:** low: workflow titles and questions, PR summaries and guest names go to the client's
  endpoint.
- **Recommendation:** keep.

#### C17. Scheduled-task webhooks through the relay

- **Component:** server, relay.
- **Code:** `apps/server/src/scheduledTasks/ScheduledTaskService.ts:129` (relay hook URL),
  `:404` (`webhookEndpoint`), wired at `apps/server/src/server.ts:626`; relay route
  `packages/contracts/src/relay.ts:1298`; receiving side
  `apps/server/src/scheduledTasks/webhookRoute.ts:18` (1 MiB cap), `:93` (relay delivery proof),
  `apps/server/src/scheduledTasks/RelayDeliveryProof.ts:19` (24-hour hold); wake call
  `apps/server/src/relay/HeldHooksWaker.ts:17` (`relay.ts:1279`), wired at `server.ts:751`,
  gated by `apps/server/src/cloud/config.ts:98`; hold toggle
  `apps/web/src/components/settings/SavedEnvironmentRows.tsx:869`; relay side, for context,
  `infra/relay/src/hooks/HookForwarder.ts:341`.
- **Destination:** the relay (`relay.t3.codes` in upstream's builds), which forwards to the
  environment.
- **Trigger:** an outside service calls the webhook of a webhook-triggered scheduled task, or a
  workflow hook (hook IDs starting `wf-`, `apps/server/src/scheduledTasks/webhookRoute.ts:96`,
  `apps/server/src/workflows/Workflows.ts:24`; workflows are a beta, off by default), in an
  environment linked to T3 Connect with a managed tunnel; with "Hold webhook requests while this
  environment is offline" on (off by default), the server asks the relay for held requests on
  each tunnel connect.
- **Data sent:** the outside service's request (headers, body up to 1 MiB, the URL's token)
  passes through the relay; with the hold setting on, the relay stores it for up to 24 hours.
- **User's control:** the choice of a webhook trigger or workflow hook; the hold toggle.
- **Category:** user-requested service.
- **Risk:** low: webhook payloads pass through, and may be held by, the relay operator.
- **Recommendation:** keep.

  **Removed by GEN-33 (#33).** Without T3 Connect ([C1](#c1-t3-connect)) there is no relay hook URL and
  nothing to hold requests while the environment is offline; a stored hold setting is removed with
  the link at startup. Webhook-triggered scheduled tasks and workflow hooks still work at the
  environment's own address, for services that can reach it (`webhookRoute.ts`), with nothing
  passing through a relay.

#### C18. Codex feedback upload

- **Component:** server, web, mobile, `packages/client-runtime`.
- **Code:** `/feedback` parsed at `packages/client-runtime/src/state/threadFeedback.ts:25` (toast
  at `:39`); sent from `apps/web/src/components/chat/useComposerSend.ts:905`, `:919` and
  `apps/mobile/src/state/use-thread-composer-state.ts:796`, `:809`; handled at
  `apps/server/src/ws.ts:2661`, `:2692`; `feedback/upload` with `classification: "bug"` and
  `includeLogs: true` at `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts:10885`.
- **Destination:** OpenAI, through the Codex CLI and its sign-in.
- **Trigger:** the user types `/feedback [reason]` in a Codex thread; there is no confirmation
  step.
- **Data sent:** the reason text, the Codex thread and Codex's logs; what Codex puts in the
  upload is its behaviour and was not observed.
- **User's control:** not typing `/feedback`.
- **Category:** user-requested service (crash or error reporting).
- **Risk:** low: the upload includes the thread and logs without a preview.
- **Recommendation:** keep.

#### C19. MCP server sign-in and gateway

- **Component:** server.
- **Code:** `apps/server/src/mcp/McpClientOAuth.ts` (sign-in: OAuth discovery, client registration,
  token exchange and refresh); `apps/server/src/mcp/McpGatewayHttp.ts` (the gateway, `/mcp/up/<name>`);
  `apps/server/src/mcpApps/McpSignIn.ts` (the status check, `status`, and `McpClientOAuth.ts`,
  asked for by `apps/web/src/components/settings/ToolsSettingsPanel.tsx` and
  `apps/web/src/components/chat/McpSignInCard.tsx:40`, gated on the switch at `McpSignIn.ts:494`;
  and after an agent's thread saves a server, at `:805`, from `t3_mcp_server_update`
  (`apps/server/src/mcp/toolkits/environment/handlers.ts:382`), gated by `gatewayCandidate` in
  `apps/server/src/mcp/mcpGatewayPolicy.ts:132`);
  the switch `mcpGatewayEnabled`
  (`packages/contracts/src/settings.ts:1672`, off by default; upstream took the switch out and
  always runs the gateway since GEN-238, so V3 Studio keeps its own) and `apps/server/src/mcp/mcpGatewayPolicy.ts`.
- **Destination:** an HTTP MCP server the user added, and the authorization server it names: its
  protected-resource and authorization-server metadata, its client registration and token endpoints.
- **Trigger:** with the gateway switched on (Labs, off by default), the user presses Sign in for an
  MCP server; a saved token is refreshed when an agent's request needs it. Agents then reach that
  server through the user's own V3 Studio server, which adds the server's token on the last hop.
  With the gateway on, opening Settings → Tools (or a thread's card asking to sign in to a server an
  agent added) also checks each switched-on HTTPS server the user added (or plain HTTP on this
  machine; plain HTTP to another machine is never checked) for which V3 Studio holds no sign-in, to
  show which need one: it fetches the server's OAuth metadata from its `/.well-known/` addresses
  (or, failing those, from the address named in the challenge to a GET of the server's own address)
  and its authorization server's, and if none answers, sends a HEAD request to the server's address.
  The same check runs once, with the gateway on, when an agent adds or changes such a server for the
  environment with `t3_mcp_server_update` (not a project's own server, which it saves with
  `projectId` and doesn't check), if that is the server the thread reaches under that name (a
  project's own server of the same name at another address takes its place, and then nothing is
  checked), to ask the user in that thread to sign in if it needs one. Discovery is cached for 10
  minutes. With the gateway off, or the server switched off, V3 Studio contacts no server for its
  status: it gates the check (upstream runs it from Settings whether or not the gateway is on). With
  the gateway off, Settings shows no sign-in status for a server it holds no sign-in for, and points
  to Labs; a switched-off server's row says Turned off, with or without a saved sign-in.
  `apps/server/src/mcpApps/McpSignIn.test.ts` checks that a server gets no request while the gateway
  is off, from Settings or when an agent adds it, and `scripts/lib/privacy-check.ts` fails if either
  gate goes. With the gateway off, Sign in on a thread's card uses the agent's own MCP sign-in
  instead (`resolve` in `McpSignIn.ts`; Claude's `mcpAuthenticate`, for one): the agent contacts the server
  and its authorization server itself, as it does for any MCP server it uses (its behaviour, see
  C4), and V3 Studio only opens the page it returns.
- **Data sent:** what the OAuth flow sends (V3 Studio registers as `PRODUCT_NAME`, "V3 Studio", with its
  callback URL; the code and PKCE verifier; the refresh token); then the agent's own MCP requests,
  byte for byte, with the server's token. Tokens stay in the server's secret store and reach no
  provider config, log, transcript or tool output. The status check sends unauthenticated GET and
  HEAD requests with no token and no body.
- **User's control:** the gateway switch; which MCP servers to add, switch on and sign in to; Sign
  out.
- **Category:** user-requested service.
- **Risk:** low: V3 Studio contacts MCP servers only once the user turns the gateway on, and only
  servers the user or their agents added (and the authorization servers they name); the token goes
  only to a server the user signed in to.
- **Recommendation:** keep, off by default (the owner brought it in under GEN-54). The owner left
  out upstream's MCP server icons (`apps/server/src/mcp/McpServerIcons.ts`), which fetch each
  HTTP server's favicon, or open an MCP session with the server's token to read the icon it
  advertises, for Settings and tool rows: the server doesn't provide their layer, so both lookups
  return none and Settings shows generic icons. `scripts/lib/privacy-check.ts` fails if the layer
  comes back.

#### C20. Custom frontends on desktop

- **Component:** desktop app.
- **Code:** `apps/desktop/src/electron/FrontendServer.ts:120` (`openDevFrontend`) and `:160`
  (`proxySigned`), used from `apps/desktop/src/app/DesktopCustomFrontend.ts:114`.
- **Destination:** the development server the user pastes in View → Use Custom Frontend…. Only
  a root `http` or `https` address on a private network host (loopback, LAN, Tailscale) or a
  `.lan` name is accepted (`frontendOrigin`, `FrontendServer.ts:81`). A build folder is read
  from disk and contacts nothing.
- **Trigger:** the user chooses Trust and Use, after comparing the server's key fingerprint
  for a Tailscale or LAN address; the saved choice reopens at each start, and the window
  reconnects to it when the server restarts.
- **Data sent:** GET requests for the frontend's own files, with a random challenge header,
  no cookies or credentials and no redirects followed (`frontendRequest`, `FrontendServer.ts:75`);
  each response must be signed by the key the user approved.
- **User's control:** View → Use Custom Frontend… and View → Restore Bundled Frontend
  (`docs/user/custom-frontends.md`).
- **Category:** user-requested service.
- **Risk:** low: requests go only to a server on the user's own network that they chose and
  approved. Plain HTTP leaves the frontend's source visible on that network, which the user
  guide warns about.
- **Recommendation:** keep (came with upstream under GEN-98).

#### C21. Workflow question notifications through Apple

- **Component:** server, iOS app.
- **Code:** `apps/server/src/push/ApplePush.ts:35` (hosts) and `:188` (`send`), called from
  `apps/server/src/push/PushNotifier.ts:242` (`pass`, payload `:295`; `notify`, payload `:341`), which reads the key with
  `apps/server/src/push/ApplePushKeyStore.ts:75` (set with `v3studio push set-key`,
  `apps/server/src/cli/push.ts:46`); phone registration
  `apps/mobile/src/features/needs-you/WorkflowPushCoordinator.tsx:34` (the device token) and `:95`
  (`push.register`, `apps/server/src/ws.ts:4017`).
- **Destination:** Apple Push Notification service, `api.push.apple.com` (TestFlight and App Store
  builds) or `api.sandbox.push.apple.com` (development builds), straight from the user's own server
  over HTTP/2. No relay is involved.
- **Trigger:** the server's owner has stored an Apple push key on it (`v3studio push set-key`), and
  an iPhone or iPad paired with it has turned on Settings → Notifications → Notify me when a
  workflow needs my answer. Then a workflow question that opens sends one notification to each such
  phone, and one silent badge update when it is answered. With no key stored, the server connects
  to nothing (the phone's setting says the server can't send notifications yet). Questions already
  open when a phone turns it on aren't sent. A project's daily digest and weekly report, each off
  until turned on in the workflow settings, send such phones one notification each.
- **Data sent:** to Apple: a token signed with the owner's key (key ID and team ID), the phone's
  device token and the app's bundle ID; the text "Needs your answer", the project's name (or the
  server's name when the question has no project), the number of open questions as the badge, and
  the question's random ID; for a digest or report, "Daily digest" or "Weekly report", the project's
  name, the IDs of the server and the thread to open, and a hash that tells it from others. Never the question, its answers, the
  workflow, the ticket or a digest's text.
- **User's control:** the phone's switch and its notification permission; the server's owner adds
  or removes the key (`v3studio push set-key`, `push clear-key`). Signing out a phone's session
  stops its notifications.
- **Category:** user-requested service.
- **Risk:** low: a project name and a random ID go to Apple, only after both the owner and the phone
  opt in.
- **Recommendation:** keep (added under GEN-182).

#### C22. An administrator's remote policy

- **Component:** server, desktop.
- **Code:** `packages/shared/src/managedPolicyFile.ts` (`readRemotePolicy`), read at startup by the
  server and by `apps/desktop/src/app/DesktopManagedPolicy.ts:39`.
- **Destination:** the one `https` address an administrator wrote in the policy file, profile or
  registry value they installed on the machine. V3 Studio ships none.
- **Trigger:** each start of the server or desktop app, only on a machine whose installed policy has a
  `remote` block. With no policy, or one without that block, nothing is requested.
- **Data sent:** a plain `GET` with no sign-in, cookies or identifiers; redirects are refused.
- **User's control:** the administrator's: remove the `remote` block. The answer counts only when a
  key in the installed policy signed it for that address; the last good copy is kept in `~/.v3studio`.
- **Category:** user-requested service.
- **Risk:** low.
- **Recommendation:** keep (came with upstream under GEN-238).

#### O1. Hosted web app links

- **Component:** server, web, mobile, desktop.
- **Code:** `packages/shared/src/connectAuth.ts:10`, `apps/server/src/auth/McpOAuth.ts:626`,
  `apps/desktop/src/app/DesktopStartupRecovery.ts:23`, `apps/web/src/branding.ts:34`, `:36`,
  `apps/web/src/legalLinks.ts:1`; mobile legal pages
  `apps/mobile/src/features/settings/lib/legal-document-url.ts:1`, rendered in a `WebView` at
  `apps/mobile/src/features/settings/components/SettingsLegalDocumentRouteScreen.tsx:100`;
  mobile associated domains and verified app links for `clerk.t3.codes` and `app.t3.codes`
  (`apps/mobile/app.config.ts:272`, `:324`; hosts at `:86`, `:122`); thread links with the
  environment and thread IDs in the path (`packages/shared/src/threadLinks.ts:223`; the
  `formatThreadLink` fallback at `:332`; mobile "Copy thread link" at
  `apps/mobile/src/features/threads/ThreadFeed.tsx:3635`); pairing
  links and QR codes for HTTPS endpoints, `/pair?host=<environment URL>&label=…#token=<pairing
  credential>` (`apps/web/src/hostedPairing.ts:13`, `:71`, `:77`, `:84`,
  `apps/web/src/components/settings/pairingUrls.ts:10`, chosen at
  `apps/web/src/components/settings/ConnectionsSettings.logic.ts:443` and
  `apps/web/src/components/settings/AuthorizedClientsSettings.tsx:178`, `:213`; the token in the
  fragment, `packages/shared/src/remote.ts:171`, read by the hosted app's script at
  `apps/web/src/components/auth/PairingRouteSurface.tsx:145`); prompt links,
  `/new?prompt=<text>&repo=<owner/name>&provider=…&model=…`
  (`packages/shared/src/promptLinks.ts:195`, `:203`, `:204`, `:206`, from
  `apps/web/src/components/promptLinks/copyPromptLink.ts:45`,
  `apps/web/src/components/chat/TimelineUserMessageRow.tsx:361`,
  `apps/web/src/components/CommandPalette.tsx:1597` and
  `apps/mobile/src/features/prompt-links/prompt-link-actions.ts:49`); the boot-failure page's
  link to upstream's new-issue form with version and platform (`apps/web/src/lib/bootError.ts:5`,
  `:353`).
- **Destination:** `app.t3.codes` (or `VITE_HOSTED_APP_URL`) thread, pairing and prompt links,
  `t3.codes` pages (download until GEN-10, mobile app, privacy policy and other legal pages), the
  fork's GitHub releases page (upstream's before #7), upstream's new-issue form, upstream's app store pages
  (`apps/web/src/components/settings/MobileAppSettingsRow.tsx:14`, `:20`) and upstream's GitHub docs
  (`apps/web/src/components/settings/MultipleAccountsNote.tsx:10`,
  `apps/web/src/components/workflows/WorkflowInbox.tsx:86`,
  `packages/contracts/src/environmentHttp.ts:532`), opened in the user's browser; the mobile app
  loads its legal pages from `t3.codes` inside the app; at install, iOS and Android verify the app's
  link domains against those hosts through Apple's and Google's services, and a signed macOS desktop
  build with passkeys declares `webcredentials:` for the Clerk host
  (`scripts/build-desktop-artifact.ts:1375`, `:1399`), which macOS verifies the same way (documented
  platform behaviour, not observed here).
- **Trigger:** someone follows a link, scans a pairing QR code or opens a legal page; ChatGPT
  sign-in from the hosted app, whose return address the desktop app or the server's callback page
  redirects to (`packages/shared/src/codexAuthHandoff.ts:98`,
  `packages/shared/src/codexAuthCallback.ts:47`, `apps/desktop/src/app/DesktopClerk.ts:173`,
  `apps/server/src/provider/CodexAuthCallbackPage.ts:17`, read at
  `apps/web/src/providerAuthDelivery.ts:20`); app install for the link verification.
- **Data sent:** nothing until followed; then a page load from upstream's site, carrying in the
  URL the environment and thread IDs (thread links), the environment's URL and label (pairing
  links; the pairing credential stays in the fragment but upstream-served script reads it and
  pairs), the prompt text, repository, provider and model (prompt links), or the version and
  platform (the boot-failure issue link), or, for ChatGPT sign-in started from the hosted app,
  the return address: on `/settings` returns the machine, project, checkout, environment and
  instance IDs in its query (a `/welcome` return keeps only `#agents:<environment ID>`,
  `packages/shared/src/providerAuthReturnUrl.ts:22`); on the desktop app's redirect only, the
  one-time OAuth callback in its fragment, which the hosted app's script reads and hands to the
  environment; the server's callback page consumes the code itself and sends the return address
  alone (`apps/server/src/provider/CodexChatGptAuth.ts:431`).
- **User's control:** sharing and following links. The hosted app URL is set in these places:
  `VITE_HOSTED_APP_URL` at build time, for web and desktop; `T3CODE_HOSTED_APP_URL` at run time
  for the server (`apps/server/src/cloud/publicConfig.ts:69`, `:86`), which governs the CLI's
  Connect sign-in page (`apps/server/src/cloud/CliTokenManager.ts:515`), thread links for outside
  MCP clients (`apps/server/src/auth/McpOAuth.ts:623`,
  `apps/server/src/mcp/McpInvocationContext.ts:187`) and the approval redirect
  (`apps/server/src/auth/mcpOAuthHttp.ts:83`); and the constant `DEFAULT_HOSTED_APP_URL`
  (`packages/shared/src/connectAuth.ts:10`, `apps/mobile/src/App.tsx:147`), which mobile prompt and
  thread links and the `formatThreadLink` fallback always use; the literal in the ChatGPT
  sign-in return check (`packages/shared/src/providerAuthReturnUrl.ts:12`); the nightly approval
  default `NIGHTLY_HOSTED_APP_URL` (`apps/server/src/cloud/publicConfig.ts:80`); and the mobile
  app-link domain `HOSTED_APP_HOST` (`apps/mobile/app.config.ts:122`). The mobile composer also
  recognises pasted `https://app.t3.codes/threads/` links by a literal (recognition only, no
  request:
  `apps/mobile/modules/t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ComposerEditorModule.kt:14`,
  `apps/mobile/modules/t3-composer-editor/ios/T3ComposerEditorModule.swift:9`).
- **Category:** other.
- **Risk:** meaningful for a fork: a fork's pairing credentials are handled by code upstream
  serves, and prompt text and environment URLs land in upstream's request logs.
- **Recommendation:** remove under GEN-1: point the hosted app URL in every place above
  (`VITE_HOSTED_APP_URL`, `T3CODE_HOSTED_APP_URL`, `DEFAULT_HOSTED_APP_URL`, the literal in
  `providerAuthReturnUrl.ts`, `NIGHTLY_HOSTED_APP_URL`, `HOSTED_APP_HOST` and the mobile composer's
  thread-link literals), and with them the thread, pairing, prompt and sign-in return links, at the
  fork's own hosted app, or pair without a hosted page.
  Done by #7 for the links a person shares:
  - Pairing links and QR codes always open the environment's own `/pair` page
    (`apps/web/src/components/settings/pairingUrls.ts`); the hosted-link builder is gone.
  - Prompt and thread links use the web app's own origin, the page the environment serves
    (`shareableLinkOrigin`, `apps/web/src/hostedPairing.ts`). The desktop and mobile apps have
    none, so they hide Copy prompt link and the mobile thread link's Copy link. Copying a thread,
    whose main use is the composer chip, gives an in-app `t3-thread://` link there instead. Either
    link pastes back into a composer as the thread's chip, as the copy carries its record
    (`threadLinkContextReferences`, `packages/shared/src/composerContextReferences.ts`); the web
    app also reads links through its own origin without one, as a chip copied out of a message
    gives. As the default browser, the desktop app opens prompt and thread links to the address of
    any environment it knows, as it does `app.t3.codes` links
    (`apps/web/src/components/desktop/DesktopWebLinkCoordinator.tsx`).
  - Outside MCP clients get hosted thread links only when the server sets
    `T3CODE_HOSTED_APP_URL` (to any app, upstream's included), and otherwise `t3-thread://` links,
    or the thread's title where the ids don't fit one (`threadLinkFor`,
    `apps/server/src/mcp/McpInvocationContext.ts`). Copy thread with no web origin copies the title
    there too.
  - The mobile app no longer claims `app.t3.codes` as an app-link domain
    (`apps/mobile/app.config.ts`: iOS `applinks:` and Android's verified intent filter). Claiming
    it made iOS (through Apple's CDN) and Android fetch upstream's association files on install,
    by themselves. The app still reads `app.t3.codes` links pasted into it; tapping one elsewhere
    no longer opens it.
  - The boot-failure page's issue link names the fork's tracker, and its triage command is `v3studio
    triage`.
  - The desktop app's could-not-start window opens the fork's releases page
    (`CLI_RELEASES_PAGE_URL`), not upstream's.

  Kept, as the owner chose: the legal and docs links, the download link, which GEN-10 (#11) then
  pointed at the fork's releases page (`CLI_RELEASES_PAGE_URL`), T3 Connect's sign-in page and its
  agent approval page (C1; unreachable since GEN-33 removed T3 Connect), and the recognition of `app.t3.codes` links, which makes no request.
  The ChatGPT sign-in return check and the `formatThreadLink` fallback for ids a `t3-thread://`
  link cannot hold (written into Markdown the app itself parses) are unchanged. GEN-33 (#36)
  removed T3 Connect's `clerk.t3.codes` app-link domains from the mobile app.

  Since then, **Settings → About → Mobile app** has linked no app store: before GEN-15 it said the
  fork had no phone app, and since GEN-15 its Releases link opens the fork's own releases page,
  `github.com/horststaley/v3studio/releases` (`CLI_RELEASES_PAGE_URL`), where the Android APK
  comes once the fork has its Android signing key. The T3 Connect phone page says so too, in text
  only.

#### O2. Favicons and remote images

- **Component:** web, desktop, mobile, `packages/shared`.
- **Code:** `packages/shared/src/favicon.ts:1`, `:16`;
  `apps/mobile/src/features/threads/ThreadMarkdownImage.tsx:58`;
  `apps/web/src/components/ChatMarkdown.tsx:1826` (Markdown images in web);
  `apps/web/src/components/pullRequest/PullRequestMarkdown.tsx:100`, `:233` (videos on their own
  line in PR and issue bodies and comments, from the forge or another site);
  `apps/web/src/components/chat/TimelineToolActivityIcon.tsx:96` (tool favicons, sent with
  `referrerPolicy="no-referrer"` at `:215`), `:110` (provider-supplied logos); provider logos
  from Claude MCP connectors' `icon_url`
  (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts:5012`,
  `packages/provider-core/src/server/mcpToolPresentation.ts:52`) and Codex app logos and page
  favicons (`apps/server/src/provider/CodexToolPresentation.ts:114`, `:159`); mobile tool icons
  `apps/mobile/src/features/threads/thread-work-log.tsx:1705`, `:1718`; the mobile gate
  `apps/mobile/src/native/remoteImageGate.tsx`, applied to every Markdown view in
  `apps/mobile/src/native/EnrichedMarkdownText.tsx`; PR and issue author
  avatars `apps/web/src/components/pullRequest/pullRequestPresentation.tsx:487`,
  `apps/mobile/src/features/pull-requests/PullRequestPresentation.tsx:59`, with URLs from the
  forge and tracker APIs (for example
  `packages/source-control-bitbucket/src/server/bitbucketPullRequestJson.ts:191`,
  `packages/issue-tracker-jira/src/server/JiraIssueTracker.ts:105`).
- **Destination:** sites the agent visited (`<origin>/favicon.ico`), `github.githubassets.com`,
  hosts of images in Markdown (agent output, PR and issue bodies, Markdown files the user
  previews), any logo or favicon URL the
  provider names for its tools and connectors, and the avatar hosts the forge or tracker names
  (such as `avatars.githubusercontent.com`, or Gravatar for some Jira and GitLab accounts).
- **Trigger:** rendering tool activity or Markdown that names them; rendering a PR or issue list
  or view. Since #10 the web and desktop clients show a placeholder naming the site for each
  remote Markdown image, video or audio clip, with Load and "Always load from this site", and a
  generic icon in place of tool favicons and provider logos, unless "Load remote images
  automatically" is on (`remoteImagesAutoLoad`, default off,
  `apps/web/src/components/chat/RemoteImageGate.tsx`); videos on their own line in PR and issue
  bodies and comments wait behind the same placeholder. Workspace files, `data:` images, loopback
  hosts and forge attachments the server fetches keep loading, and so do forge avatars; a forge
  image or video the server can't fetch waits behind the placeholder, since the client would
  load it straight from the forge's site, and a forge attachment whose kind only the server's
  copy shows (such as GitHub's `user-attachments` links) shows a link instead. Since
  #12 the mobile app does the same: a message's held-back images keep their placeholder,
  with a bar naming the sites and offering "Load images" and "Always load from" the site (a tap
  on a placeholder loads that image), Markdown `<video>` tags don't play (the app
  already dropped well-formed ones; a malformed one the native parser would still play stays
  text unless its site may load), and tool
  favicons and provider logos show the generic icon, as do model chips whose provider has its
  own icon image. Swiping through a message's or a pull
  request's images in the viewer skips held-back ones, and a forge image the server can't fetch
  waits there too.
- **Data sent:** GETs from the client, with its IP address and referrer policy.
- **User's control:** "Load remote images automatically" (default off), each image's Load and
  "Always load from this site" (`remoteImageAllowedHosts`), in Settings → Chat → Remote images;
  on mobile, the same switch and a way to forget the sites in Settings → Appearance → Remote
  images, kept on the phone. Forge avatars have no setting.
- **Category:** other.
- **Risk:** low: third-party sites learn when a client renders their content.
- **Recommendation:** keep, with remote images held back by default (#10, #12).

#### O3. Triage playbook and issue filing

- **Component:** CLI (`v3studio triage`) and server (in-app triage).
- **Code:** `apps/server/src/triage/triagePrompt.ts:37` (fetch a newer playbook from upstream's
  `main` and follow it), `:101` (search upstream's issues), `:138` (file an issue on upstream's
  repository with the user's `gh`); `apps/server/src/cli/triage.ts:174`; in-app triage
  (`apps/server/src/ws.ts:2909`) has the server fetch upstream's source with `git`
  (`apps/server/src/triage/TriageService.ts:21`, `:102`).
- **Destination:** `raw.githubusercontent.com` and `github.com` / `api.github.com`, upstream's
  `pingdotgg/t3code`.
- **Trigger:** the user runs `v3studio triage` or starts triage in the app; the agent asks before
  filing.
- **Data sent:** the issue text the user approves, which describes their machine and problem.
- **User's control:** running triage; approving the issue.
- **Category:** other.
- **Risk:** meaningful: upstream's `main` can change the instructions an agent with shell access
  follows on the user's machine, and fork bugs go to upstream's tracker.
- **Recommendation:** remove under GEN-1, or point it at the fork's playbook and tracker. Done by
  #7: the playbook (`.github/triage/PLAYBOOK.md`, bundled byte for byte) no longer fetches a
  newer copy, clones and searches the fork (`horststaley/v3studio`), and files nothing: the agent
  writes the report in the session and the user files it on the fork's form. In-app triage clones
  the fork's source (`apps/server/src/triage/TriageService.ts`).

#### O4. Spellchecker dictionaries on Windows and Linux

- **Component:** desktop (Electron).
- **Code:** `apps/desktop/src/app/DesktopSpellcheck.ts:49` (`prepare` copies the bundled dictionaries
  for the system's languages to where Chromium opens them, and each session's dictionary download
  goes to a `file:` URL at `:93`), run by the session-created hook in
  `apps/desktop/src/app/DesktopApp.ts:423` before the app is ready; the dictionaries come from
  `apps/desktop/scripts/build-spellcheck-dictionaries.mjs` at build time, with the source of the
  GPL and LGPL ones from Chromium's dictionary repository, which ships next to them.
- **Destination:** none. Electron's default is Google's dictionary CDN (`redirector.gvt1.com`),
  which Chromium's checker uses when a session's dictionary is missing. The app copies its own
  first, and points the download at a `file:` URL, which Chromium's downloader can't fetch, so a
  missing one fails on the machine.
- **Trigger:** none over the network. At startup each session loads its dictionaries from disk.
- **Data sent:** nothing.
- **User's control:** none needed.
- **Category:** other.
- **Risk:** none.
- **Recommendation:** done under GEN-39. #5 and #14 had turned the checker off on Windows and Linux,
  as Chromium fetches a session's dictionary as soon as the session exists: Fork CI's Connections
  job saw the desktop app reach `redirector.gvt1.com` and a Google download mirror at startup. Since
  GEN-39 the app ships Chromium's Hunspell dictionaries, from the Electron release it runs on, for
  each UI language that has one: English (US), German, Spanish, French, Korean, Polish, Portuguese
  (Brazil), Russian and Swedish (none exists for Japanese or Chinese). It checks the system's
  languages that have one, or English. On Windows, Chromium may use the system's own checker
  instead. The Connections job fails if the desktop app loads no bundled dictionary, or reaches a
  host the inventory doesn't list. macOS keeps its own system checker.

#### O5. Google favicon service

- **Component:** web, desktop renderer, `packages/shared`.
- **Code:** `packages/shared/src/favicon.ts:74` (`faviconUrlForOrigin` builds
  `https://www.google.com/s2/favicons?domain=<host>`); called for each external link the web
  client renders as Markdown, except known forge hosts, which get a built-in icon
  (`apps/web/src/components/chat/MarkdownExternalLink.tsx:11`, `:25`), and links without text or
  pull request autolinks (`apps/web/src/components/ChatMarkdown.tsx:1614`, rendered at `:1615`),
  which
  covers chat, Markdown file previews
  (`apps/web/src/components/files/FileMarkdownPreview.tsx:30`) and PR and issue bodies
  (`apps/web/src/components/pullRequest/PullRequestMarkdown.tsx:165`), and as the fallback icon
  of preview-browser tabs (`apps/web/src/components/RightPanelTabs.tsx:666`).
- **Destination:** `www.google.com` (`/s2/favicons`).
- **Trigger:** rendering a chat message, a Markdown file preview, a PR or issue body, or a
  preview tab with a public link; on by default.
  Private hosts are filtered out (`isPublicFaviconHost`).
- **Data sent:** the link's hostname, from the client.
- **User's control:** none.
- **Category:** other.
- **Risk:** low: Google learns which sites the user's chats, files and PRs link to, and when.
  Provider-supplied logos (O2) can point at the same service (a recorded Claude connector logo does,
  `apps/server/testkit/fixtures/claude_mcp_tool_presentation/output.ts:42`),
  so removing `faviconUrlForOrigin` does not stop every request to it.
- **Recommendation:** remove under GEN-1: use `<origin>/favicon.ico` as O2 does, or no icon.
  Done by #5, with no icon: Markdown links show a globe, or the forge's own icon for a known forge
  host, and a preview tab shows only the favicon the preview browser captured from the page.
  Fetching `<origin>/favicon.ico` for each link would tell every linked site when the user reads a
  message. `faviconUrlForOrigin` is gone; provider-supplied logos (O2) are unchanged.

#### O6. GitHub star check

- **Component:** web, desktop renderer, `packages/source-control-github`.
- **Code:** `apps/web/src/components/GitHubStarPrompt.tsx:17` (`pingdotgg/t3code`), `:149`,
  `:161`, called after each sent prompt from
  `apps/web/src/components/chat/useComposerSend.ts:1743`; the server asks GitHub with the
  user's account (`packages/source-control-github/src/server/driver.ts:71`) and stars on the
  user's say-so (`:88`).
- **Destination:** `api.github.com` (`/user/starred/pingdotgg/t3code`).
- **Trigger:** automatic, while the server has GitHub credentials (a sign-in, `GH_TOKEN`,
  `GITHUB_TOKEN` or the `gh` login, as in C7; the code notes the account may not be the user's
  on a shared server, `apps/web/src/components/GitHubStarPrompt.tsx:115`). The prompt count
  persists in the browser (`:153`), so after the sixth prompt ever, the check runs once per
  session, until the user dismisses it or GitHub reports the repository already starred
  (`:161`, `dismiss()` at `:25`).
- **Data sent:** the user's GitHub credentials and the question whether they starred upstream's
  repository.
- **User's control:** dismissing the prompt.
- **Category:** other.
- **Risk:** low: it asks GitHub about upstream's repository with whatever credentials the
  server holds, without the user asking.
- **Recommendation:** remove under GEN-1: a fork has no reason to ask about upstream's stars.
  Removed by #5: the prompt, the `sourceControl.starred` and `sourceControl.star` RPCs and the
  GitHub driver's star methods.

#### O7. Agent-rendered HTML pages

- **Component:** server, web, desktop renderer, mobile.
- **Code:** `apps/server/src/mcp/toolkits/html/tools.ts:27` (`html_preview` and `html_render`:
  "Remote URLs are blocked by default: no CDN scripts, styles or web fonts" since #10, before
  that "Remote URLs load as-is"); headless Chrome sends its traffic through a SOCKS proxy that
  refuses every remote host unless "Agent HTML may load remote content" is on
  (`allowAgentHtmlRemoteContent`, default off), and otherwise blocks only local networks
  (`apps/server/src/htmlRender/headlessChrome.ts:205`,
  `apps/server/src/htmlRender/publicProxy.ts`), and intercepts only the page and document
  navigations (`headlessChrome.ts:471`); clients show renders and HTML file previews under a
  sandbox CSP that, since #10, allows only inline content and the server's own resources
  (`default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:`) unless the viewer presses
  "Load remote content", which reloads that page with the old CSP (a `remote` key the server
  signs for that page's URL through `assets.htmlRemoteContentKey`, so a page can't grant itself
  remote content; `apps/server/src/assets/AssetAccess.ts`, `apps/server/src/http.ts:90`), in
  `apps/web/src/components/files/BrowserDocumentFrame.tsx:324`,
  `apps/web/src/components/chat/HtmlRenderDialog.tsx` and
  `apps/mobile/src/features/threads/HtmlRenderWebView.tsx:99`, and the mobile HTML file preview
  `apps/mobile/src/features/files/WorkspaceFileWebPreview.tsx:71`.
- **Destination:** any host the page references (CDNs and the like).
- **Trigger:** an agent calls `html_preview` or `html_render`, or the user opens an HTML file;
  since #10 the server loads remote content only with "Agent HTML may load remote content"
  on, and the clients only for a page whose "Load remote content" button the user
  presses (on web and desktop, a draft HTML attachment carries the same policy in a `<meta>`
  tag, since no server serves it; on mobile, a draft not yet sent opens from a local `file://`
  URI with no policy, a known limit of #12). The policy can't stop everything: a page can still navigate its own frame to another
  site (a link, a script or a meta refresh), and the client's browser may still resolve or connect
  to hosts named in `dns-prefetch` or `preconnect` hints, or reach a STUN server through WebRTC,
  which no CSP directive covers. The server's render refuses all of these at its proxy. The
  mobile app shows pages the server serves under the same policy; #12 adds its "Load remote content" button
  to inline renders, full-screen renders and HTML file previews
  (`apps/mobile/src/features/files/useHtmlRemoteContent.ts`).
- **Data sent:** GETs from the server's IP and from each viewing client's IP.
- **User's control:** the "Agent HTML may load remote content" setting (default off) and each
  page's "Load remote content" button.
- **Category:** other.
- **Risk:** low: the page's hosts learn when it is rendered and viewed.
- **Recommendation:** keep, with remote content blocked by default (#10, #12).

#### O8. MCP app frames

- **Component:** server, web, mobile.
- **Code:** CSP builder `packages/shared/src/mcpApp.ts:168` (domain filter `:45`, `:60`);
  snapshot `apps/server/src/mcpApps/McpAppSnapshot.ts:78`, `:82`, served at
  `apps/server/src/http.ts:214`; web `apps/web/src/components/chat/McpAppFrame.tsx:84`, `:507`,
  from `apps/web/src/components/chat/TimelineAssistantRows.tsx:392`; mobile
  `apps/mobile/src/features/threads/McpAppWebView.tsx:499`, `:572`; providers
  `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts:10338`, `:10362`,
  `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts:5407`, `:5454`.
- **Destination:** the origins an MCP server declares for its app (`resourceDomains`,
  `connectDomains`, `frameDomains`); with none declared, only inline, `data:` and `blob:`
  resources load and `connect-src` is `'none'`.
- **Trigger:** a tool of an MCP server connected to the user's provider returns a `ui://` HTML
  resource and a client shows it; on by default.
- **Data sent:** GETs for the app's resources, and whatever the app's script sends to its
  declared origins, from each viewing client's IP.
- **User's control:** which MCP servers the provider connects; no setting.
- **Category:** other.
- **Risk:** low: an MCP server the user connected decides what its app loads and sends.
- **Recommendation:** keep.

#### O9. Office preview fonts

- **Component:** web (desktop's renderer and the hosted app too).
- **Code:** `apps/web/src/components/files/office/fonts.ts` (`configureFontCdn({ baseUrl: false })`).
- **Destination:** none. Without that call, `@betteroffice/fonts` loads its font faces from
  `cdn.jsdelivr.net`.
- **Trigger:** opening a Word, PowerPoint or Excel file preview. The server also reads such a file's
  text for an agent (`apps/server/src/provider/officeText.ts`); that uses no fonts and loads nothing.
- **Data sent:** nothing; the faces load from the app's own files.
- **User's control:** none needed.
- **Category:** other.
- **Risk:** none while the switch stays; the privacy check (`scripts/privacy-check.ts`) keeps it.
- **Recommendation:** keep the switch.

#### O10. Element picker in the preview browser

- **Component:** desktop.
- **Code:** `apps/desktop/src/preview/PageWorld.ts` imports `react-grab/primitives` only.
- **Destination:** none. react-grab's core, which the app doesn't import, fetches
  `www.react-grab.com/api/version` and imports Google Fonts.
- **Trigger:** picking an element in the preview browser.
- **Data sent:** nothing.
- **User's control:** none needed.
- **Category:** other.
- **Risk:** none while only the primitives are imported; the privacy check keeps it so, in the
  source and in the built desktop bundle.
- **Recommendation:** keep.

#### O11. Android WebView Safe Browsing

- **Component:** mobile (Android).
- **Code:** none in the app: Android System WebView turns Safe Browsing on by default (Android 8
  and later) for every `WebView` the app opens, among them
  `apps/mobile/src/features/threads/HtmlRenderWebView.tsx`,
  `apps/mobile/src/features/files/WorkspaceFileWebPreview.tsx` and the preview browser; the app
  sets no `android.webkit.WebView.EnableSafeBrowsing` meta-data and never calls
  `setSafeBrowsingEnabled`. From the platform's documentation; not observed here.
- **Destination:** Google Safe Browsing, through Google Play services.
- **Trigger:** a page or subresource loads in a WebView; on by default.
- **Data sent:** nothing for most loads: the device checks each URL against a local list of hash
  prefixes that Play services keeps up to date for every app on the phone. When a URL's hash
  matches a prefix, the device sends that short prefix (not the URL) to Google to get the full
  hashes, with its IP address.
- **User's control:** none in the app; Android's own Safe Browsing setting where the device has
  one.
- **Category:** other.
- **Risk:** low: Google learns, at most, that the device loaded a page whose hash shares a prefix
  with a listed one, and when.
- **Recommendation:** keep (the owner's choice under GEN-13). It warns before phishing and malware
  pages, which agent-made and previewed pages can link to, and the shared list means turning it
  off in this app would hide little from Google.

### Install-time

#### I1. Installing the `t3` CLI

- **Component:** the `t3` npm package and the install scripts.
- **Code:** the published `t3` package is a launcher with no dependencies
  (`scripts/build-npm-launcher.ts:38`); on first run it downloads `SHA256SUMS` and the platform
  archive and checks one against the other (`scripts/npm-launcher/t3.mjs:79`).
  `scripts/install.sh:20`, `:200`, `:205` and `scripts/install.ps1:23`, `:162`, `:167` do the
  same; the app shows them as `curl -fsSL <script URL> | sh` and `irm <script URL> | iex`
  (`apps/server/src/cli/install.ts:54`, `apps/web/src/components/InstallT3Commands.tsx:24`), with
  the fork's scripts on GitHub since #7, and upstream's `https://t3.codes/install.sh` and
  `https://t3.codes/install.ps1` before.
- **Destination:** the npm registry (the launcher); `raw.githubusercontent.com` (the install
  scripts, from the fork's repository); `github.com` release downloads of the fork,
  `horststaley/v3studio`, and the install scripts' version lookup on `github.com` (stable,
  `scripts/install.sh:200`) or `api.github.com` (nightly and preview, `:205`). Before #7, the
  install scripts came from `t3.codes`, upstream's site, and the releases from `pingdotgg/t3code`.
- **Trigger:** `npm i -g t3` or `npx t3` and the launcher's first run of a version; running an
  install script.
- **Data sent:** package and release downloads.
- **User's control:** `T3CODE_RELEASE_BASE_URL` repoints the launcher's and the install scripts'
  downloads; the install scripts still look up the version on GitHub, in the fork's releases
  (upstream's before #7), unless
  `T3CODE_VERSION` is set (`scripts/install.sh:189`, `scripts/install.ps1:151`); the user's npm
  configuration.
- **Category:** install-time.
- **Risk:** meaningful for a fork until #7: every documented CLI install path fetched upstream's
  builds, checked only against a checksum list from the same place. The launcher itself runs no install
  scripts. A from-source install runs `node-pty`'s install script, which only reads its bundled
  prebuilds unless none fits and `node-gyp` fetches Node headers from `nodejs.org`; of the
  server's other runtime dependencies checked (`ffi-rs`, `@ff-labs/fff-node`, `transcribe-cpp`,
  `@anthropic-ai/claude-agent-sdk`, `@cursor/sdk`, `@muse-code/sdk`, `playwright-core`,
  `undici`), none has an install script.
- **Recommendation:** remove under GEN-1, or point the launcher, the install scripts and the
  commands the app shows at the fork's own releases. The desktop installs the README documents
  (Homebrew, winget, scoop, Nix, and the AUR packages, which fetch upstream's AppImages against
  pinned checksums) are third-party package channels outside this audit; they too install
  upstream's builds. GEN-15 removed the AUR packaging from the repository.
  Done by #7 for the fork's own paths: the install scripts, the npm launcher's download and
  the commands the app shows (`apps/server/src/cli/install.ts`,
  `apps/web/src/components/InstallT3Commands.tsx`, the service preflight's reinstall hint) name
  the fork's releases and its scripts on GitHub (`CLI_INSTALL_SCRIPT_URL`), not `t3.codes`. The
  app and the CLI's hints no longer suggest `npx t3`, `pnpm dlx t3` or `bunx t3`, even when the
  CLI itself runs under one (`apps/server/src/cli/invocation.ts`): the `t3` package on npm is
  upstream's.

## Method

- **Scope:** the list covers connections made by v3studio's own code and the dependencies it
  ships, and is not exhaustive (see Limits). For third-party CLIs the server starts (provider CLIs,
  forge CLIs, package managers), it records which ones and when; their own traffic is outside its
  scope, except the forge CLIs' telemetry, which was checked
  ([Telemetry](#telemetry-removed-under-gen-4)), and their update checks
  ([U3](#u3-provider-version-checks)).
- **Base:** `71f2b6a06f036abc794cb0bc51529a3f382a80c1`, read with `git grep` (no ripgrep here).
  Nothing was built, installed or run.
- **Hosts:** every `http(s)://host` literal in `apps/server`, `apps/web/src`, `apps/desktop`,
  `apps/mobile`, `packages/*`, `native/*` and `scripts`, outside tests, fixtures, translations
  and Markdown, counted and traced to its call site; documentation, schema and license URLs
  dropped.
- **Calls:** every file outside tests that builds an HTTP request (`HttpClientRequest.*`,
  `fetch(`, `http(s).get/request`, `new WebSocket(`, `new EventSource(`, `net.fetch`) in the
  server, packages and clients, read to find calls whose host comes from configuration.
- **Telemetry:** every user of `AnalyticsService`, every `record(` call, the OTLP and relay
  tracing layers, and the keywords PostHog, Sentry, Axiom, OTLP, OpenTelemetry, Firebase,
  Segment, Amplitude, Mixpanel, Bugsnag, Datadog, Statsig and LaunchDarkly. The dependency
  patches under `patches/` were not searched in the first pass; a reviewer found the Cursor SDK
  item in Limits there.
- **Defaults:** settings defaults in `packages/contracts/src/settings.ts`, environment variables
  (including the `T3CODE_FEATURE_FLAGS` feature flags, `packages/shared/src/FeatureFlags.ts`),
  managed policy, build-time values in the Vite configs and `.env.example`, and the release
  workflow that injects them.
- **Dependencies:** runtime dependencies of the server, web, desktop, mobile and shared packages
  from their `package.json` files and `pnpm-lock.yaml`; `allowBuilds` in `pnpm-workspace.yaml`
  and `.pnpmfile.cjs`. Package manifests and tarballs fetched from the npm registry into a
  scratch folder outside the repository, read and never run: install scripts of the CLI's
  runtime dependencies, `node-pty`'s install scripts, `@clerk/shared`'s telemetry collector,
  and what `expo-observe` collects.
  The translation libraries (`gt-*`) load committed catalogs through `loadTranslations` with no
  project ID or API key (`apps/web/src/i18n/initializeI18n.ts`,
  `apps/mobile/src/i18n/I18nProvider.tsx:13`, `apps/desktop/src/i18n/messages.ts:36`).

### Limits

- **Dependencies:** read one level deep, plus the SDKs named above. Transitive dependencies were not
  audited, and behaviour that depends on vendor services (Clerk, Expo, Firebase, `expo-observe`,
  `electron-updater`) is described from their source or documentation, not observed. The Android
  app's pairing QR scanner (`expo-camera` with `barcodeScannerEnabled`,
  `apps/mobile/app.config.ts:422`, scanning on
  `apps/mobile/src/features/connection/ConnectionsNewRouteScreen.tsx:343`) links Google's ML Kit
  barcode scanner (`com.google.mlkit:barcode-scanning` 17.3.0 and
  `com.google.android.gms:play-services-code-scanner` 16.1.0, per `expo-camera` 58.0.14's Android
  build file), whose usage logging, like C8's, is Google's documented SDK behaviour with no switch
  (GEN-14, #15, lists it in `docs/user/telemetry.md`): the data C8 lists for every ML Kit feature,
  and no image or barcode contents; the barcode scanner's extra auto-zoom data (a session id, zoom
  changes and a predicted barcode box) comes only with auto zoom, which `expo-camera`'s camera view
  doesn't turn on, and the app doesn't call the code scanner's `launchScanner`. GEN-16's Android
  check (#30) saw the app upload it to `firebaselogging.googleapis.com` about 20 seconds after the
  scanner opened; GEN-35 blocks that upload as C8 says. iOS scans with Apple's AVFoundation, with no
  Google SDK. GEN-15's release APK build
  (`android-apk.yml`, step "Summarize what the APK carries", versionCode 29940230) lists these
  Google libraries in the release runtime classpath: ML Kit's `barcode-scanning`,
  `barcode-scanning-common`, `common`, `vision-common` and `vision-interfaces` (the QR scanner),
  `genai-common` and `genai-speech-recognition` (C8's voice input); Play services'
  `code-scanner`, `mlkit-barcode-scanning` and `mlkit-document-scanner`, with `auth`, `fido`,
  `identity-credentials` and `cloud-messaging`; and Firebase's `messaging`, `installations` and
  `datatransport`. The document scanner came from `expo-camera`, and the app never opened it.
  `expo-camera` links it unless the Gradle property `expo.camera.document-scanner-enabled` is
  `false`, but only when it is built from source: its prebuilt library always lists the scanner.
  As the owner chose (GEN-15), `apps/mobile/plugins/withAndroidNoDocumentScanner.cjs` sets that
  property and `apps/mobile/package.json` builds `expo-camera` from source
  (`expo.autolinking.buildFromSource`), so later APKs leave `play-services-mlkit-document-scanner`
  out. The merged manifest's intent filters name only the app's own
  `io.github.horststaley.v3studio.*` callback hosts. The provider CLIs and SDKs the app runs
  (Codex, Claude Code, Cursor and the rest) send their own telemetry under their own settings, as
  can the forge CLIs C7 runs and the package managers U3 and C14 run; for those third-party CLIs the
  doc records which ones the app starts and when. The forge CLIs' own telemetry was checked
  ([Telemetry](#telemetry-removed-under-gen-4), `docs/user/telemetry.md`), and so were their update
  checks ([U3](#u3-provider-version-checks)); anything else they send by themselves, and what the
  provider CLIs, SDKs and package managers send, is outside this audit.
  One bundled SDK is known: the bundled `@cursor/sdk@1.7.0` carries an analytics client
  (`aiserver.v1.AnalyticsService` with `TrackEvents`, a SHA-256 prompt hash module) and Statsig's
  client (`statsigapi.net`, `featureassets.org`, `prodregistryv2.org`, `api.statsigcdn.com`, and
  `cloudflare-dns.com` for a DNS-over-HTTPS TXT lookup of `featureassets.org` from its fallback
  resolver), as `patches/@cursor__sdk@1.7.0.patch` shows. V3 Studio loads that SDK only for a Cursor
  provider with the user's API key (C4), through `createRequire`
  (`packages/provider-cursor/src/server/sdk.ts`), so the package's `require` entry,
  `dist/cjs/index.js`, kept outside the server's bundle (`scripts/lib/cli-external-packages.ts`).
  GEN-14 (#15) traced it there. The analytics client sends `sdk.run.created`, `sdk.run.completed`,
  `sdk.run.send_latency`, `sdk.operation.failed`, `sdk.executor.startup`,
  `sdk.mcp.admin_tool_limit` and `sdk.request.pr_opened` events, with the SDK version, OS and
  architecture, the model, the prompt's length and SHA-256 hash, error codes and request ids, to
  `TrackEvents` on Cursor's backend (`CURSOR_BACKEND_URL`, or `api2.cursor.sh`), batched every 3
  seconds with an access token for the user's API key; no setting turns it off, so #17 empties the
  function every event goes through (`Z` in the `require` and `import` builds, `OA` in the Bun
  build) in `patches/@cursor__sdk@1.7.0.patch`: no event is queued, batched or sent, and the
  Privacy check guards all three. The Statsig client
  never reaches Statsig: the SDK builds it (`dist/cjs/858.js`) with
  `networkConfig.preventAllNetworkTraffic`, `disableLogging` and `disableStorage`, and hands it the
  configuration it fetches from Cursor's own `AnalyticsService/BootstrapStatsig`;
  `@statsig/client-core` 3.31.0 returns before every GET and POST and every error report when
  `preventAllNetworkTraffic` is set, so its fallback DNS lookup never runs, and its one other path,
  a `sendBeacon` of logged events while a page unloads, is behind `disableLogging`
  (`EventLogger.js:191`). The gates it reads decide goal continuation and the team's MCP tool
  limits.
  Transitive dependencies: GEN-3's scan of the built web, desktop and server bundles (Fork CI's
  Build job) finds none of the removed hosts on `main` at `9eec4fe391`, and of the lockfile's
  packages only the Cursor SDK's Statsig client and the marketing site's `@astrojs/telemetry`
  (outside this audit, see Left out) are reporting SDKs by name. GEN-15 removed the marketing site,
  and with it `@astrojs/telemetry`.
- **Runtime:** the audit captured no traffic, so a call built in a way the searches above miss
  could remain. Since #14, Fork CI's Connections job runs the built server, web client and desktop
  app on Linux with no sign-in and fails on a host they reach that `outbound-hosts.json` doesn't
  list as contacted (`scripts/runtime-connection-check.ts`), as GEN-16's Android Connections job
  (#30) does for the Android app; signed-in flows, packaged builds, Windows, macOS and iOS stay
  unobserved. Resources that a rendered page names (O7), an MCP app declares (O8) or the preview
  browser opens (C9) depend on the page, the MCP server or the user, so the searches above can't list their
  hosts. The committed prebuilt binaries (libghostty for iOS and Android, the two `.wasm` files in
  `apps/web/src/terminal/ghostty/vendor/`) were not audited beyond a string search, which finds no
  host they connect to and no crash-reporting code (the iOS archive is libghostty-vt's
  release build). The three committed package tarballs
  (`apps/mobile/deps/react-native-enriched-markdown-1.2.0-t3.21-cc403e25.tgz`,
  `apps/mobile/deps/react-native-screens-5.0.0-t3.64.tgz`,
  `apps/web/deps/pierre-words-0.2.2-t3.9-95a24f16.tgz`) are outside `git grep`; reviewers extracted
  and string-searched them and found no runtime host beyond documentation links and
  `react-native-enriched-markdown`'s Markdown image downloader (O2). Local-network and link-local
  probes were left out: for example the background service connects to the cloud metadata address
  `169.254.169.254:80` once per process, sending only `GET /` with that address as its host, to tell
  whether it runs in a cloud (`apps/server/src/environment/DirectEndpoints.ts:160`, `:206`). Upstream
  also makes a server that listens on this machine alone listen on its private addresses while T3
  Connect serves it (`apps/server/src/environment/PrivateNetworkListener.ts`); V3 Studio refuses
  Connect, so that listener never opens (`apps/server/src/cloud/ManagedEndpointRuntime.ts:1248`).
- **Left out:** the vendored references under `.repos/` (no shipped build imports them, per
  `AGENTS.md`); the marketing site `apps/marketing`, since removed (GEN-15); the services under `infra/`, beyond what
  the app sends them (C1, C3, T6); CI workflows, which a separate ticket replaces, except where
  they set what release builds bake in; build and maintainer scripts that ship in no build
  (`scripts/generate-release-notes.ts` calls OpenAI, `scripts/lib/third-party-licenses.ts`
  fetches SPDX data, signing scripts call `timestamp.acs.microsoft.com`,
  `packages/effect-codex-app-server/scripts/generate.ts` and
  `apps/server/scripts/fetch-expo-schema.ts` fetch schemas); developer installs from source
  (`ensure:electron` downloads Electron, `esbuild` and `sharp` install scripts, and the
  `react-native-enriched-markdown` tarball's postinstall, allowed at `pnpm-workspace.yaml:26`,
  which when pnpm first builds it (a fresh install, or after its pins change) downloads the
  tree-sitter runtime from `github.com`, 19 grammars in 18 packages from `registry.npmjs.org`,
  and RaTeX's prebuilt iOS framework and source archive (Swift sources, fonts) from `github.com`,
  the runtime and both RaTeX archives against pinned SHA-256s, and compiles them into the mobile
  app; read, not run); `evals/`.
