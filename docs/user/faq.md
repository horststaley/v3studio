# FAQ

## Is V3 Studio a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. V3 Studio drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use V3 Studio instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `v3studio up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use V3 Studio with my Claude Code subscription?

Yes.

## How much does V3 Studio cost?

Nothing. You pay your own model/agent providers. V3 Studio has no hosted service of its own: you reach your host over a LAN, Tailscale, a VPN, or SSH.

## Can I fork or redistribute V3 Studio?

Yes, for the source code. The [MIT License](https://github.com/pingdotgg/t3code/blob/main/LICENSE) covers source code only—not T3 Code's trademarks, name, wordmark, logos, or icons. Any public fork or build must use its own branding and clearly state that it is unofficial and not affiliated with T3 Tools, Inc. See [TRADEMARK.md](https://github.com/pingdotgg/t3code/blob/main/TRADEMARK.md).

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in V3 Studio drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update V3 Studio](./updating.md) on the machine running your agents.

## How do I use V3 Studio remotely?

Your agents run wherever the V3 Studio server runs (desktop, server, or VPS). Run `v3studio up --lan` on that machine and connect over your LAN or Tailscale. V3 Studio has no T3 Connect. See [Remote access](./remote-access.md).

## How do I use V3 Studio on my phone?

The Android app comes as an APK with this fork's releases once the fork has its Android signing key; until then, build the app from source. There is no iPhone build, and the T3 Code apps in the App Store and Google Play are upstream T3 Code's. The mobile app connects to your computer with a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Why does my connection keep dropping?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. Adding a second route, such as Tailscale beside your LAN, lets the app fall back to it ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Will I get banned for using my subscription?

No. V3 Studio stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

V3 Studio intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), V3 Studio can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does V3 Studio support local models?

No. V3 Studio focuses on frontier coding agents.

## Does my code go to T3 servers?

No. Code and prompts go directly from your machine to your chosen provider, and your devices reach your host directly. V3 Studio has no T3 Connect, so nothing it runs goes through T3's relay or a Cloudflare tunnel.

V3 Studio collects no telemetry: no usage events, crash reports, or connection traces. See [Telemetry and diagnostics](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup in **Settings → Worktrees → Cleanup**, or run **Delete now** in **Settings → Maintenance → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `v3studio` binary for Intel Macs (build a server from source there, see [Intel Macs](./install.md#intel-macs)), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Command** in **Settings → Providers** if needed.
