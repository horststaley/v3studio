# Telemetry and diagnostics

V3 Studio collects no telemetry. Its server, desktop app, web app, and mobile app send no usage events, crash reports, connection traces, or agent feedback reports, and there is no setting or environment variable that turns any of it back on. Some tools and libraries V3 Studio runs send their own; see [Tools V3 Studio runs](#tools-v3-studio-runs).

What was removed:

- **Product usage events.** The server no longer sends events to `ingest.t3.codes`, and clients no longer send install or device IDs with their connections. `T3CODE_TELEMETRY_ENABLED` does nothing.
- **T3 Connect connection traces.** No client exports relay traces to a hosted collector. The mobile **Send connection traces** switch is gone.
- **Mobile crash reports.** The app no longer reports errors or startup timings, and the **Send crash reports** switch is gone.
- **Agent feedback.** Agents have no `t3_feedback` tool, the `v3studio feedback` command is gone, and **Settings → Labs → Agent feedback** is gone. Threads that hold a past feedback card still open; the card is no longer shown.

## Data left on your machine

Removing telemetry did not delete what earlier versions stored. V3 Studio no longer reads any of it, and you can delete it:

- The `anonymous-id` file in the server's state folder.
- The browser's `t3code:analytics-device-id` local storage entry, and the mobile app's `t3code.analytics.device-id` secure storage entry.
- The agent feedback tables in the server database, and the `agentFeedback` server setting.

A [managed policy](./managed-policy.md) that sets `limits.telemetry` still loads; the value is ignored.

## Tools V3 Studio runs

Some command-line tools and agent providers the server runs send their own usage data. The server turns that off for every command it starts, and its integrated terminals and agent shells inherit the same settings. If one of these variables is already set in the server's environment, its value is kept. The desktop app reads only a fixed set of variables from your login shell, so a value you export in your shell profile reaches its terminals but not the server:

| Variable                          | Tool                                                            | What it stops                                               |
| --------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------- |
| `AZURE_CORE_COLLECT_TELEMETRY=no` | Azure CLI (`az`)                                                | Usage data sent to Microsoft                                |
| `GLAB_SEND_TELEMETRY=0`           | GitLab CLI (`glab`)                                             | Usage events sent to your GitLab host                       |
| `GH_TELEMETRY=0`                  | GitHub CLI (`gh`), also when Git uses it as a credential helper | Usage and sign-in refresh events                            |
| `HOMEBREW_NO_ANALYTICS=1`         | Homebrew (`brew`)                                               | Analytics for provider version checks and updates           |
| `DISABLE_TELEMETRY=1`             | Claude Code (`claude`)                                          | Usage telemetry sent to Anthropic                           |
| `DISABLE_ERROR_REPORTING=1`       | Claude Code (`claude`)                                          | Error reports sent to Anthropic                             |
| `SRC_NO_TELEMETRY=1`              | TanStack Source CLI (`src`)                                     | The CLI's own telemetry                                     |
| `ORIGIN_NO_TELEMETRY=1`           | Cursor Origin CLI (`origin`)                                    | Usage events sent to Cursor                                 |
| `GRAPHITE_DISABLE_TELEMETRY=1`    | Graphite CLI (`gt`)                                             | Command traces sent to Graphite                             |
| `KIRO_DISABLE_TELEMETRY=1`        | Kiro CLI (`kiro-cli`)                                           | Usage data and error reports sent to AWS                    |
| `COPILOT_TELEMETRY_DISABLED=true` | GitHub Copilot CLI (`copilot`)                                  | Usage and sign-in events sent to GitHub and Microsoft       |
| None needed                       | Forgejo CLI (`fj`)                                              | Nothing: it sends no usage data                             |
| None needed                       | Gitea CLI (`gt`)                                                | Nothing: it sends no usage data                             |
| None needed                       | GitCafe CLI (`cafe`)                                            | Nothing: it sends traces only if you set `CAFE_TELEMETRY=1` |

The forge CLIs were checked at these releases:

- [Forgejo CLI v0.7.0](https://codeberg.org/forgejo-contrib/forgejo-cli/src/tag/v0.7.0) has no telemetry. It contacts only the servers your repositories or commands point it at, and Codeberg's release list for `fj version --check`.
- [Gitea CLI v2.1.0](https://gitea.com/gitea/cli/src/tag/v2.1.0) has no telemetry. Unasked, it contacts only your own servers and, to check for a new release, gitea.com.
- GitCafe CLI 0.14.0 (`@gitcafe/cli` on npm) reports its own traces to your GitCafe host only if you set `CAFE_TELEMETRY=1`, and `DO_NOT_TRACK=1` overrides that; its changelog says so from 0.9.0.
- Cursor Origin CLI 2026.11.30-17-55-23-60289cd, the stable release, records each command you run with the flags you passed, how it ended, how long it took, whether an agent ran it, and the repository's owner and name, and sends them to Cursor when Cursor has turned usage telemetry on for your account. `origin config get-telemetry` shows whether it's on. Cursor's docs don't describe this; the CLI's own `config set-telemetry` and `config get-telemetry` commands do, and `ORIGIN_NO_TELEMETRY=1` also stops it sending the name of each command with its requests.
- Graphite publishes neither the source of its CLI nor any documentation of its telemetry. The server starts Graphite's `gt` only when it's the `gt` on your PATH, to tell it apart from the Gitea CLI. In Graphite CLI 1.7.20, the last release published as readable JavaScript, `GRAPHITE_DISABLE_TELEMETRY` stops the trace sent to Graphite for each command, which carries your Git email, the command line, the repository's owner and name, and its path on disk. It doesn't stop the events some commands send to Graphite, such as `gt undo`, `gt abort`, `gt auth --token`, `--help` and Graphite's MCP server, and nothing else turns those off; the server's own checks run none of them. Graphite CLI 1.8.7, still the latest release on 4 December 2026, contains the variable's name, but what it gates there couldn't be read.

TanStack Source is in private beta and doesn't publish what the `src` CLI's telemetry contains. The two `src auth` commands its integration runs always get `SRC_NO_TELEMETRY=1`, even if you set another value.

Kiro CLI collects usage data and error reports by default for individual accounts. Its docs name no variable for this; their switch is a saved setting, `kiro-cli settings telemetry.enabled false`. Kiro CLI 3.8.2's own code names `KIRO_DISABLE_TELEMETRY`, beside `Q_DISABLE_TELEMETRY`, the variable the Amazon Q Developer CLI it grew from reads: that CLI turns its telemetry off when the variable is set, whatever its value. If Kiro reads it the same way, the Kiro sessions V3 Studio starts, and a `kiro-cli` in its terminals, send none, whatever Kiro's own setting says.

The GitHub Copilot CLI sends GitHub usage events for each signed-in session. The README of its SDK (`@microsoft/copilot-sdk` 2.0.16) says `COPILOT_TELEMETRY_DISABLED=true` stops them for the whole process, with the events its sign-in sends, and that only the exact value `true` counts. GitHub Copilot is a provider you turn on yourself; until then the server never starts it.

`DISABLE_TELEMETRY` also stops Claude Code from fetching feature flags, so features that need them are unavailable in V3 Studio's Claude sessions and in a `claude` you start in its terminals, among them the advisor tool, skills from MCP servers, and skills and plugins synced from your claude.ai account. Claude Code treats any non-empty value as off, so if you need them, add `DISABLE_TELEMETRY` with an empty value to the Claude provider's **Environment variables** in **Settings → Providers**, and for the terminals, `export DISABLE_TELEMETRY=` in your shell profile. The server does not set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which would also stop Claude Code's update checks.

Codex has no variable for this. The server, and `v3studio triage --agent codex`, start it with `-c analytics.enabled=false`, which stops the analytics it sends to OpenAI, unless the `config.toml` in your Codex home (`CODEX_HOME`, or `~/.codex`) or the provider's launch arguments set `analytics` at the top level themselves. A value in a profile, a project's `.codex/config.toml` or `/etc/codex/config.toml` is overridden.

The Cursor SDK, which runs only for a Cursor provider you set up with your own API key, would send Cursor its own usage events: when a run starts and ends, with the model, the prompt's length and a fingerprint (SHA-256 hash) of the prompt, error codes, timings, and pull requests a run opened. It has no switch for this, so V3 Studio patches the SDK it bundles (1.7.0) to drop them before they are queued; none is sent. The SDK still fetches its feature settings from Cursor for its Statsig client, which contacts no Statsig server.

V3 Studio has no T3 Connect, so its apps leave out T3 Connect's sign-in (Clerk). The web and desktop apps carry none of Clerk's code, and the mobile app none of its native sign-in or profile screens, so there's no Clerk telemetry to turn off.

These have no switch the server can set when it starts them:

- Antigravity keeps its **Enable Telemetry** choice with your Google account. Turn it off in `/config` in its CLI, or under **Settings → Account** in the app (checked at 1.5.24).
- Muse Code 1.4.25 has a `telemetry.enabled` setting in its `settings.json`, which Muse's docs don't describe; the server doesn't change it.
- No telemetry switch or reporting service was found in fx 0.0.18. Agents you install from the ACP registry may have their own; see each vendor's documentation.

The server also turns off the update checks of the forge CLIs it runs, in the same way: `GH_NO_UPDATE_NOTIFIER=1` and `GH_NO_EXTENSION_UPDATE_NOTIFIER=1` for GitHub's `gh`, `GLAB_CHECK_UPDATE=0` for GitLab's `glab` (unless you set it, or its other name `CHECK_UPDATE`), and `GITEA_CLI_NO_UPDATE_NOTIFIER=1` for the Gitea CLI. V3 Studio's terminals inherit these too; a value your shell profile sets for one of them wins there. To find the Azure CLI's version it runs `az version`, not `az --version`, which asks Microsoft for the newest release every time. The Azure CLI has no switch for the checks it makes by itself: `az --version` and its help pages in your terminal, and any `az` command, the server's version and sign-in checks included, whenever its saved version check is empty: its first run after an install, its second after an update, or every run if it can't save that check (checked at 2.94.0).

V3 Studio never installs or runs `cloudflared`, T3 Connect's tunnel, which would report crashes and some tunnel errors to Sentry with your machine's name.

Pi sends analytics only if you opt in (`enableAnalytics`, off by default). OpenCode has no usage reporting in its source; its OpenTelemetry export is off unless you set `OTEL_EXPORTER_OTLP_ENDPOINT`.

## Export diagnostics to your own OpenTelemetry receiver

Logs, traces, and metrics stay on your machine unless you send them to a receiver you choose. Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.

## Agent activity for mobile notifications

Upstream T3 Code's **Publish agent activity** sends project and thread titles, model names, and turn status to the T3 Connect relay for push notifications and live activities. V3 Studio has no T3 Connect, so its hosts publish nothing there, whatever that setting says; see [Mobile notifications](./mobile-notifications.md).

## What other sites see by default

These defaults keep third-party sites from learning when you read a thread or open a page. Each is one click or one setting away:

- **Remote images.** In the web and desktop apps, an image, video or audio clip that Markdown loads from another site shows a placeholder naming the site, with **Load** and **Always load from this site**. Tool icons show a generic icon instead of the site's favicon or the provider's logo. Turn on **Settings → Chat → Remote images → Load remote images automatically** to load them all. Workspace files, inline (`data:`) images, images from your own machine, and attachments and avatars from your forge load either way.
- **Remote images on mobile.** The mobile app holds back the same images: a message shows a bar naming the sites, with **Load images** and **Always load from** the site, and tapping an image's placeholder loads it. Tool icons show a generic icon, and model chips show the provider's bundled logo instead of its own icon image. **Settings → Appearance → Remote images** has **Load remote images automatically** and a row that forgets the sites you always load. The phone keeps these settings itself; they don't follow you to the web or desktop app.
- **Agent HTML pages.** Pages an agent renders and HTML files you preview don't load scripts, styles, fonts or images from other sites. Press **Load remote content** on a page to load them (on mobile, the globe button above an inline page, or the button at the bottom of a full-screen page or HTML file). The server's own render of the page blocks them too, unless **Settings → Browser → Agent HTML may load remote content** is on. On mobile, an HTML file attached to a message you haven't sent yet opens without this block, so its page can load from other sites. The block can't stop everything in your browser: a page can still navigate its own frame to another site, and your browser may still look up or connect to sites a page names as prefetch or preconnect hints, or reach a server through WebRTC.
- **The headless browser.** The server renders agent HTML and runs server previews in Chrome for Testing's headless shell, a 105–132 MB download from Google's `storage.googleapis.com`. It downloads it only when you press **Download** in **Settings → Browser** or on a server preview, or after you turn on **Download the headless browser when needed** there. Until then, an agent's HTML preview or a server preview stops and says what it needs; an agent's render still shows the page, without the server measuring its height.
- **Desktop app updates.** The desktop app asks GitHub for the releases of the repository it was built from only when you ask: you press **Check for Updates** in **Settings → About** or **Check for a newer version** in the window shown when it could not start, switch the update track, or a paired device asks it to update. Turn on **Automatic update checks** there to have it ask shortly after it starts, every hour, and when your computer wakes. With it off, you get no notice of new versions or security fixes until you check. It never downloads a release by itself either way.
- **Agent version checks.** The server asks npm, the agents' vendors (Anthropic, OpenAI, Google and others) or the package manager that installed them for newer versions of the agent CLIs it has installed only when you ask: you press **Check agents now** in **Settings → Providers** (on mobile, in the environment's settings), which checks each enabled, installed agent once, or you update an agent, which checks its version before and after. Turn on **Settings → Maintenance → Look for new agent versions** to have each status check, and opening an agent's setup in **Settings → Providers**, look them up too (at most hourly). With it off, you get no notice of new agent versions or security fixes, and no **Update now** for an agent, until you check.
- **Location in the desktop preview browser.** Sites in the preview browser can't ask for your location; their requests are refused without a prompt. Turn on **Settings → Browser → Let preview sites ask for your location** to get a prompt for each site again. A site you allow then uses Chromium's location lookup, which asks Google.

## Push notifications on Android

The Android app leaves out Firebase Messaging, which only T3 Connect's push notifications used, so it never registers a push token with Google or sends Firebase's delivery metrics.

## Google's ML Kit on Android

The Android app scans pairing QR codes and transcribes voice input with Google's ML Kit, which would send Google its own usage data. By Google's [data disclosure](https://developers.google.com/ml-kit/android-data-disclosure) (last updated 14 May 2025), that's the device's make, model and Android version, the app's package name and version, an identifier for the app's installation, the ML Kit feature and its version, its settings (such as the camera image's format and size), the size of its input and output, how long it took, and events and error codes. For voice input, which uses ML Kit's on-device speech model, Google also lists user or device identifiers and the language it's set to recognize. The disclosure lists no images, audio, QR code contents or transcripts. Google offers no switch for it, so V3 Studio's Android app is built so that the Google library that would upload these logs has nowhere to send them, so it discards each one without storing or sending it. Scanning and voice input still work, and the Android APKs V3 Studio builds are checked for that way out before they ship. The check covers only this one way: a later ML Kit release could send its logs another way. What Google Play services does on its own, such as downloading the speech model, is outside the app. The app uses ML Kit for these two features only, and the APK leaves out ML Kit's document scanner, which the camera library would otherwise include and the app never opens. On iOS the app uses Apple's own frameworks instead.

## Safe Browsing on Android

Android's WebView, which the mobile app uses for agent HTML pages, HTML file previews and the preview browser, checks pages with Google Safe Browsing. Your phone compares each address with a list it keeps locally; only when an address matches does it send Google a short hash prefix, never the address itself. V3 Studio leaves this on because it warns you before phishing and malware pages.
