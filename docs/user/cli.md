# CLI reference (`v3studio`)

The `v3studio` command runs and manages V3 Studio servers, background services, remote access, threads, workflows, and diagnostics. Run `v3studio --help` or `v3studio <command> --help` for full flags.

See [Install V3 Studio](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/horststaley/v3studio/main/scripts/install.sh | sh` or `irm https://raw.githubusercontent.com/horststaley/v3studio/main/scripts/install.ps1 | iex`).

## Running and connecting

| Command                              | Description                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `v3studio [path]` / `v3studio start` | Start a foreground server and open the web app (optionally in a project directory).                          |
| `v3studio serve`                     | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`). |
| `v3studio app [path]`                | Open a directory as a project/thread in the running desktop app.                                             |
| `v3studio up`                        | Interactive setup for LAN remote access plus background service (`--lan`, `--no-lan`, `--yes`).              |
| `v3studio status`                    | Show how other devices can reach this host (`--json`).                                                       |
| `v3studio pair`                      | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                |

## Background service and updates

| Command                     | Description                                                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v3studio service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `v3studio update [version]` | Update `v3studio` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                              |
| `v3studio install`          | Install this version as the `v3studio` command. To install the background service, run `v3studio service install`.                                  |
| `v3studio uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.v3studio/userdata` and `service.env`).                                  |

## Threads, projects, and workflows

| Command             | Description                                                                                                                                                                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v3studio thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-v3studio-thread).                  |
| `v3studio project`  | Manage projects on the host (e.g. `v3studio project add <path> --track <folder>`).                                                                                                                                                                                                 |
| `v3studio workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                                             |
| `v3studio tickets`  | Back up and restore V3 Studio's own tickets (`export [file]`, `import <file>`). The server also writes one file a day to `~/.v3studio/userdata/backups/tickets/` and keeps 30. Pictures and files of tickets go to a `ticket-files` folder beside the file; keep the two together. |

## Environments, auth, themes, and policy

| Command                | Description                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v3studio environment` | Name this environment on every device (`v3studio environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `v3studio auth`        | Manage pairing codes and sessions (`pairing create`, `session list/revoke/issue`).                                                                                                          |
| `v3studio theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                         |
| `v3studio policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                     |

## Diagnostics and maintenance

| Command                  | Description                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `v3studio doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `v3studio browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `v3studio browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `v3studio trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `v3studio triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the V3 Studio triage playbook.             |
