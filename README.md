# <img src="./assets/prod/logo.svg" alt="V3 Studio logo: a white v3 on a teal tile" width="40" height="40"> V3 Studio

**An unofficial fork based on the T3 Code source code.** It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. [T3 Code](https://github.com/pingdotgg/t3code) is T3 Tools' project; this repository changes its code so that the app sends no telemetry of its own and no longer makes the calls to T3 Tools' services, Google and GitHub listed below. It still connects to some services by itself; [what still connects](#what-still-connects) says which.

V3 Studio shows its own name and icons, and says in Settings and on its Welcome page that it is an unofficial fork. It installs beside T3 Code with its own app ids, URL scheme (`v3studio://`), background service and data folder (`~/.v3studio`), so its data stays apart from T3 Code's. Its command is `v3studio` where T3 Code's is `t3`. [Install](./docs/user/install.md#running-beside-t3-code) says what it keeps apart from T3 Code and how to move your T3 Code data over.

Its features and docs come from T3 Code. The docs about privacy, installing and updating describe V3 Studio; others may still describe T3 Code's own builds, apps and services, or call the app by an older name.

![V3 Studio in dark mode: a thread in the tidepool project where Claude has planned the work as a task list, run a search and changed two files, and now waits for approval to run the upload tests](./.github/readme/thread.webp)

## What it is

V3 Studio runs the coding agents on your machine and gives them one interface. Start a thread at your desk, then follow it from another computer or your phone.

It works with Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, V3 Studio can control it.

- **Your subscriptions.** It drives the agents you are already signed in to, and resells nothing.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads.
- **Remote ready.** Run agents on any machine, and connect over your local network or Tailscale ([remote access](./docs/user/remote-access.md)).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request.

![The finished thread beside the Diff panel, which shows the new rate limiter file and the lines added to the upload route](./.github/readme/diff.webp)

<p align="center">
  <img src="./.github/readme/phone-approval.webp" alt="The same thread at a phone's width, waiting for approval to run the upload tests" width="300">
  &nbsp;&nbsp;
  <img src="./.github/readme/phone-done.webp" alt="The thread at a phone's width after approval, with Claude's summary of the change" width="300">
</p>

## What this fork changes

- **No telemetry.** The server, desktop app, web app and mobile app send no usage events, analytics install or device IDs, crash reports, connection traces or agent feedback reports of their own, and no setting turns them back on ([telemetry](./docs/user/telemetry.md)). Google's ML Kit, which the Android app uses to scan pairing QR codes and transcribe voice input, logs its own usage for Google with no switch; the app is built so it discards them unsent ([ML Kit](./docs/user/telemetry.md#googles-ml-kit-on-android)).
- **The tools the app starts are asked not to report.** For the agent and forge CLIs it runs (Claude Code, Codex, `gh`, `glab`, `az` and others), the server sets their telemetry opt-outs where the tool has a switch the server can set, and turns off the update checks of Claude Code, OpenCode, Pi, `gh`, `glab`, Gitea's `gt` and, on Windows, Kiro, in most cases leaving a value you set yourself alone. [Telemetry](./docs/user/telemetry.md#tools-v3-studio-runs) lists the tools with no telemetry switch the server can set, with what you can do, and the audit's [provider version checks](./docs/privacy/outbound-connections.md#u3-provider-version-checks) entry says which update checks are off.
- **Three unasked-for calls removed.** Link favicons no longer come from Google's favicon service, the check whether you starred the upstream repository on GitHub is gone, and the desktop app's spellchecker on Windows and Linux uses dictionaries it ships instead of downloading them from Google (macOS keeps its own).
- **Nothing fetched from upstream at run time.** The app uses the model manifest and triage playbook it ships with, and files no issues on the upstream repository.
- **Pairing, prompt and thread links point at your own environment.** Pairing links open your environment's own pairing page, and prompt and thread links copied from the web app use its own address, not T3 Code's hosted app. Some links still go to T3 Code's sites: legal and docs links, and a thread link whose ids an in-app link can't hold ([hosted web app links](./docs/privacy/outbound-connections.md#o1-hosted-web-app-links)).
- **No T3 Connect.** T3 Tools' hosted remote tunnel is gone from what V3 Studio runs: no build or server can turn it on, whatever settings it's given, so nothing reaches T3 Tools' relay or their Clerk sign-in, and the server never runs `cloudflared`. You reach your host over your LAN, Tailscale, a VPN or SSH instead ([remote access](./docs/user/remote-access.md)). The apps and the CLI no longer offer it or its guest links, hosted MCP sign-in and push notifications. The apps leave out Clerk's SDK, and the Android app leaves out Firebase Messaging, since only Connect used them. Its code stays in the source, unused, and a privacy check fails the build if a change turns it back on ([T3 Connect](./docs/privacy/outbound-connections.md#c1-t3-connect) in the audit).
- **Its own tickets.** V3 Studio keeps issues in its own database, so a project needs no Linear or Jira. Once a day the server backs them up to `~/.v3studio/userdata/backups/tickets/tickets-YYYY-MM-DD.json` and keeps the last 30 days; copying that folder off the machine is up to you. To bring a day's file back on a fresh server, run `v3studio tickets import <file>`: it keeps every key and never gives one out again.
- **Updates and installs come from this fork.** `v3studio update`, `v3studio service install`, the release lookups in Settings and the install scripts use this repository's releases, not upstream's.

These changes reach the desktop and mobile apps' code too: the mobile app has no crash reports, performance metrics, connection traces or over-the-air updates of its own, and no build of either can turn on T3 Connect. **This fork has no desktop or mobile builds yet.** The desktop and phone apps on T3 Code's website and in the app stores are T3 Tools' own builds of T3 Code, which include the telemetry and calls this fork removed.

## What still connects

V3 Studio still makes the connections its features need: to the agents and model providers you set up, to your Git remotes and forges (it runs `git fetch` for open projects and looks up their pull requests with the credentials you have), to the sites an MCP app's server names for it, and to the pages you or an agent open in the preview browser. Remote environments you reach over Tailscale or SSH stay on your own machines and network.

Some connections wait until you ask. Markdown images and videos from other sites wait behind a placeholder until you load them (your forge's avatars and attachments still load), and the favicons and logos beside tool calls show a generic icon; an HTML page an agent renders doesn't load scripts, styles, fonts or images from other sites until you press **Load remote content**; the server downloads its headless browser, Chrome for Testing from Google, only when you press **Download** or turn on its download in **Settings → Browser**; the desktop app asks the releases of the repository it was built from for a new version only when you ask: you press **Check for Updates** or the could-not-start window's **Check for a newer version**, switch the update track, or a paired device asks it to update, unless you turn on **Settings → About → Automatic update checks**; and the server asks npm, the agents' vendors or their package managers for newer agent versions, and offers to update an agent, only when you press **Check agents now** in **Settings → Providers** (or update an agent it found behind), unless you turn on **Settings → Maintenance → Look for new agent versions**. With the update checks off, you hear of new versions and security fixes only when you check. [Telemetry](./docs/user/telemetry.md#what-other-sites-see-by-default) says how to change each.

The [outbound connections audit](./docs/privacy/outbound-connections.md) lists every connection found, with what it sends and when. It was made by reading the code: no traffic was captured, so a connection built in a way its searches missed could remain, and it doesn't cover what the agent CLIs, SDKs and package managers the app starts send by themselves. [Telemetry](./docs/user/telemetry.md) says what was removed and what the tools the app runs still send.

## Get it

There are no releases yet, so build it from source. You need [Vite+](https://viteplus.dev/guide/) (`vp`), which provides the pinned Node version:

```bash
git clone https://github.com/horststaley/v3studio.git
cd v3studio
vp i
vp run dev
```

Open the pairing URL it prints. `vp run dev:desktop` runs the desktop app. The [development runbook](./docs/operations/00_development.md#first-checkout) has the details.

Once this repository publishes releases, these scripts will install the `v3studio` command from them:

```bash
curl -fsSL https://raw.githubusercontent.com/horststaley/v3studio/main/scripts/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/horststaley/v3studio/main/scripts/install.ps1 | iex
```

`npx t3` runs T3 Code's own npm package, not this fork.

### Sign in to an agent

You need one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. The [provider guides](./docs/README.md#providers) have the steps for each agent.

## Documentation

- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [Telemetry](./docs/user/telemetry.md) and the [outbound connections audit](./docs/privacy/outbound-connections.md)
- [Architecture overview](./docs/internals/01_architecture.md)

[All docs](./docs/README.md) has the full list.

## Contributing

Issues are turned off on this repository. Please don't take problems with this fork to T3 Code's maintainers: they don't make or support it.

## License

The source code is licensed under the [MIT License](./LICENSE), which keeps T3 Tools, Inc.'s copyright notice.

## Trademarks

The MIT license covers **only the source code**. It grants no rights to T3 Tools, Inc.'s trademarks, branding or trade dress, including the **T3 Code**, **T3 Connect** and **T3 Tools** names, the T3 wordmark, logos and application icons.

This project is an unofficial fork and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. The app built from this repository uses its own name, V3 Studio, and its own icons. If you fork or redistribute this code, use your own branding and say plainly that your project is unofficial. See T3 Tools' [trademark and branding policy](./TRADEMARK.md).
