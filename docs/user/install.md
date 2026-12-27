# Install V3 Studio

V3 Studio runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install V3 Studio on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch V3 Studio first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `v3studio` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/horststaley/v3studio/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/horststaley/v3studio/main/scripts/install.ps1 | iex
```

The scripts download `v3studio` from [this repository's releases](https://github.com/horststaley/v3studio/releases). This fork hasn't published any releases yet, so until it does, build from source with the [development runbook](../operations/00_development.md#first-checkout). Set `T3CODE_CHANNEL=nightly` for nightly builds or `T3CODE_VERSION=<ver>` to pin a version. On macOS and Linux, if the desktop app already set up a newer `v3studio`, the script keeps it unless you set one of these. This fork hasn't published its `v3studio` npm package either; `npx t3` runs upstream T3 Code's, not this fork.

| Task                          | Command                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------- |
| Start server and open web app | `v3studio` (or `v3studio ./my-project`)                                       |
| Start server without browser  | `v3studio serve`                                                              |
| Set up remote access          | `v3studio up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `v3studio service install` ([Background service](./background-service.md))    |
| Update                        | `v3studio update`                                                             |
| Reclaim database space        | `v3studio doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `v3studio uninstall`                                                          |

If `v3studio` reports a server is already running, connect with `v3studio pair` or pass a separate `--base-dir`. Run `v3studio --help` for all commands.

### Intel Macs

There is no standalone `v3studio` binary for Intel Macs. Build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/horststaley/v3studio
cd v3studio && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

This fork has no desktop app builds yet. Run the desktop app from a source checkout with `vp run dev:desktop` ([development runbook](../operations/00_development.md#first-checkout)), or package an installable build yourself ([Desktop artifacts](../operations/00_development.md#desktop-artifacts)).

The T3 Code desktop apps on upstream's releases page and in package managers (Homebrew, winget, Scoop, the AUR, Nix) are upstream T3 Code's builds, not this fork's.

### The `v3studio` command

An installed (packaged) desktop app bundles `v3studio` and sets it up on first launch (manage anytime under **Settings → About → v3studio command**); a desktop app run with `vp run dev:desktop` doesn't. Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `v3studio app` (or `v3studio app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). V3 Studio manages its own server runtime inside WSL automatically. With **WSL only** on, the `v3studio` command installs inside that distro, where it uses the same server and data as the app.

## Running beside T3 Code

This fork installs beside T3 Code and keeps its own state: its data lives in `~/.v3studio` (T3 Code's is in `~/.t3`), its desktop app has its own profile, app id and `v3studio://` links, and its background service has its own name (`v3studio.service` on Linux, `io.github.horststaley.v3studio.service` on macOS, a `v3studio-…` scheduled task on Windows). Its command is `v3studio` where T3 Code's is `t3`, so both can be on your `PATH`; the desktop app's launcher is `~/.v3studio/bin/v3studio`. Its [managed policy](./managed-policy.md) has its own locations, and its Linux screen-capture helpers, including the GNOME extension (V3 Studio SnapShots), are installed apart from T3 Code's. It has no T3 Connect: no build or server of this fork can turn it on ([Remote access](./remote-access.md)).

Nothing moves over by itself. To start with your T3 Code threads and settings, first pause your scheduled tasks in T3 Code ([Scheduled tasks](./project-settings.md#scheduled-tasks-and-webhooks)), so the copies arrive paused. Then quit both apps and stop T3 Code's background service if it runs one (`t3 service uninstall` from T3 Code; install it again afterwards if you still want it), so nothing writes to `~/.t3` while you copy. Then copy once:

- **Server data**: copy `~/.t3/userdata` to `~/.v3studio/userdata` (on Windows, `%USERPROFILE%\.t3\userdata` to `%USERPROFILE%\.v3studio\userdata`). Then, in the copy, delete `environment-id`, `secrets/server-signing-key.bin` and every `secrets/cloud-*.bin` file: without that, both servers share one environment id and one session signing key, and the copy keeps T3 Code's T3 Connect link and credential, which V3 Studio has no use for. V3 Studio makes a new id and key on its next start; pair your devices with it. Saved remote environments don't carry over either (they're encrypted with T3 Code's key); add them again.
- **Threads and scheduled tasks**: after the copy, both apps hold the same threads and scheduled tasks. Resume each scheduled task in only one app, or it runs twice. Treat the copied threads as moved: work on them in one app only, and don't delete a thread in one app while the other still uses it, because deleting it removes the Git checkpoints both copies' diffs and reverts rely on.
- **Desktop app**: window size and position, and app settings such as the sidebar layout, come over with `userdata`. What the desktop app keeps in its own browser storage, such as dismissed notices, doesn't carry over.
- **Background service**: run `v3studio service install` from this fork. T3 Code's own service keeps running until you remove it from T3 Code.

## Mobile app

The Android app comes as an APK with this fork's [GitHub releases](https://github.com/horststaley/v3studio/releases), outside Google Play, once the fork has its Android signing key, as **Settings → About → Mobile app** says. Until then, build the app from source (see the [mobile app's README](../../apps/mobile/README.md)). Once a release carries the APK:

1. On the phone, download `v3studio-<version>-android.apk` from the latest release.
2. Open it, and allow your browser or file manager to install unknown apps when Android asks.
3. To update, install the next release's APK over it, by hand or with an app such as Obtainium that watches the repository's releases. Each APK is signed with the fork's key, so Android installs it only over an app from the same fork.

There is no iPhone build: build the iPhone app from source on a Mac (see the [mobile app's README](../../apps/mobile/README.md)). The T3 Code apps in the App Store and Google Play are upstream T3 Code's, not this fork's.

The mobile app connects to a server on another machine via [remote access](./remote-access.md).

## Providers

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when V3 Studio can't update that installation.

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

- **Command**: If a CLI isn't on the server's `PATH` (common with version managers), set **Command** in the provider's settings.
- **Updates**: Select an outdated provider and click **Update** (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during V3 Studio's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 v3studio serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how V3 Studio works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating V3 Studio](./updating.md): keep apps, servers, and providers up to date.
