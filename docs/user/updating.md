# Updating V3 Studio

V3 Studio clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

With **Automatic update checks** on (see [Check for updates](#check-for-updates)), the desktop app on a machine that is always on (up about 22 hours a day for two of the last three days) downloads a release it finds for its current track in advance. On other machines, such as laptops and new installs, updates download when you choose to update. Preparing an update leaves the app running. Choose when to install it, since restarting can interrupt work. Nightly builds can download several times a day. The desktop app also waits for you when Windows or NetworkManager marks the connection as metered. Servers running as a V3 Studio background service don't look for updates by themselves: they download one when you update them.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline, manual-only, or already refused by the server's own check) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Check for updates

The desktop app doesn't look for a new release by itself: it looks when you press **Check for Updates** in **Settings → About** or **Check for a newer version** in the window shown when it could not start, switch the update track, or a paired device asks it to update. Turn on **Automatic update checks** there to have it look on GitHub shortly after it starts, every hour, and when your computer wakes. It installs a release only when you ask, and only one signed with this fork's release key; with automatic checks off, it downloads one only when you ask too. Setting `T3CODE_DISABLE_AUTO_UPDATE` turns its updater off entirely.

Agents are the same: **Settings → Maintenance → Look for new agent versions** is off by default, so the server doesn't ask npm, the agents' vendors or their package managers for newer versions by itself. Press **Check agents now** in **Settings → Providers** (on mobile, **Settings → Environments**, then the environment) to have it ask once, for each enabled, installed agent: the sidebar then marks one it found behind as outdated, and **Update now** and **Update all** appear for it. Until you check or turn the setting on, you get no notice of new agent versions or security fixes.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `v3studio update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.
- The track's newest release comes from this fork's GitHub releases, which don't record database changes yet, so a switch to the other track stops at a notice that the release predates database checks. Use `v3studio update --channel <track>` on the host instead.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once V3 Studio starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older V3 Studio versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).                    |
| Installed `v3studio` CLI            | Run `v3studio update <version>` on the host (then `v3studio service restart` if you declined the restart prompt). |

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments; they appear for a provider the server found a newer version of. With **Look for new agent versions** off, press **Check agents now** there first; each press checks once, and an update it finds stays offered until that agent's version changes. Each server checks for provider CLI updates through npm, the agents' vendors or the package manager that installed them (Homebrew, pnpm or Chocolatey, for example), using its own registry and proxy settings: in the background with the setting on, when you press **Check agents now**, and again when you update. Running chats keep using their current CLI until they end; new sessions pick up the new CLI automatically. Model lists come from the catalog bundled with your V3 Studio build and change only when you update V3 Studio.

Turn on **Automatically update provider CLIs** (**Automatic updates** on mobile) in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires **Look for new agent versions**).

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile. A provider's own page in **Settings → Providers** can also install a recommended version and copy the update command, and **Update all** at the top of **Providers** updates every provider that is behind on the environments you have selected. It leaves out environments you can only view and installations V3 Studio can't update itself, and it is hidden while a project is selected.
- Update the mobile app by installing a new build. It takes no over-the-air updates: it runs only the code its build shipped.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the V3 Studio home directory.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside V3 Studio, since stopping the service closes V3 Studio's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends. On Linux:
  1. Stop the service: `systemctl --user stop v3studio`.
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default V3 Studio home: `mkdir -m 700 ~/v3studio-backup && cp ~/.v3studio/userdata/statev2.sqlite* ~/v3studio-backup/`. Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
  3. Run the command from the message (`v3studio update --yes --base-dir <V3 Studio home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that V3 Studio home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available (with automatic update checks off, press **Check for a newer version** first) or **Copy details** for a bug report.

### Update refused: old service launcher

An app update replaces the server process, but an older background service launcher keeps running until the service restarts. Launchers from before `0.1.16` (or launchers whose version cannot be verified) can damage the database if an update rolls back, so V3 Studio refuses the remote update and leaves everything running unchanged.

#### If the error gives a `v3studio service restart` command

Your service definition already points to a safe launcher, and only the old launcher process is still running. Run the `v3studio service restart` command from the error on the server machine (keeping its `--base-dir` flag if shown), wait for the server to reconnect, and update from the app again. You do not need the manual steps below.

#### Manual update on the server

Use these steps when a restart is not enough or the running launcher could not be verified.

> **Warning:** This manual update path makes **no automatic database backup**. Do not skip the backup step below.

First, identify the V3 Studio home directory (`<V3 Studio home>`) and database path for the service:

- The default V3 Studio home is `~/.v3studio` on Linux/macOS and `%USERPROFILE%\.v3studio` on Windows (`$HOME\.v3studio` in PowerShell).
- If the service uses a custom home, run `v3studio service status` or inspect the installed service definition:
  - **Linux**: Check `T3CODE_HOME` in `systemctl --user cat v3studio.service` (`~/.config/systemd/user/v3studio.service`).
  - **macOS**: Check `T3CODE_HOME` in `~/Library/LaunchAgents/io.github.horststaley.v3studio.service.plist`.
  - **Windows**: Check the `--base-dir` argument in the `v3studio-<domain>-<user>` task's action in Task Scheduler.
- The database is `<V3 Studio home>/userdata/statev2.sqlite` (versions before `0.1.0` use `state.sqlite`).

Then follow these steps in order:

1. **Disconnect all V3 Studio SSH environments for this home** on every desktop before stopping the service. Keep them disconnected on every desktop until recovery is complete, so a desktop SSH environment does not reconnect and start another server against the same database while the service is stopped. Regular SSH terminals can stay open.
2. **Stop the running service** while keeping its service definition installed:
   - If you started `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - **Linux**: Run `systemctl --user stop v3studio.service`. Keep the unit installed.
   - **macOS**: Run `launchctl bootout gui/$(id -u)/io.github.horststaley.v3studio.service`. Keep the plist (`~/Library/LaunchAgents/io.github.horststaley.v3studio.service.plist`).
   - **Windows**: Open Task Scheduler, find the `v3studio-<domain>-<user>` task (for `%USERDOMAIN%` and `%USERNAME%`), **disable** it, and then **End** it. Keep the task.
3. **Wait for both the launcher and server processes to exit completely** before touching the database:
   - **Linux**: Confirm `systemctl --user status v3studio.service` shows the service is inactive with no running processes.
   - **macOS**: Confirm `launchctl print gui/$(id -u)/io.github.horststaley.v3studio.service` reports that the service could not be found (plain `bootout` can return before shutdown finishes).
   - **Windows**: Confirm the task shows Ready/Disabled in Task Scheduler and no `v3studio.exe` process for this home is still running.
4. **Copy the database with its `-wal` and `-shm` files** (this path makes no automatic backup):
   - **Linux / macOS** (replace `~/.v3studio` with your `<V3 Studio home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```sh
     mkdir -m 700 ~/v3studio-backup && cp ~/.v3studio/userdata/statev2.sqlite* ~/v3studio-backup/
     ```
   - **Windows (PowerShell)** (replace `$HOME\.v3studio` with your `<V3 Studio home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```powershell
     New-Item -ItemType Directory "$HOME\v3studio-backup" -ErrorAction Stop | Out-Null
     Copy-Item "$HOME\.v3studio\userdata\statev2.sqlite*" "$HOME\v3studio-backup\" -ErrorAction Stop
     ```
   Use a new backup directory name if `v3studio-backup` already exists so you never overwrite an earlier backup or mix `-wal` files from different runs. Verify that the main database file and any `-wal` and `-shm` files beside it were copied.
5. **Run the update in a fresh terminal outside V3 Studio** (a fresh PowerShell window on Windows):
   - **Linux / macOS**:
     ```sh
     v3studio update --yes --base-dir ~/.v3studio
     ```
   - **Windows (PowerShell)**:
     ```powershell
     v3studio update --yes --base-dir "$HOME\.v3studio"
     ```
   Replace `~/.v3studio` / `$HOME\.v3studio` with your `<V3 Studio home>` so an outside shell's `T3CODE_HOME` cannot redirect the update. Pass `--channel nightly` if this host tracks Nightly, or pass an exact release (`v3studio update <version> --yes --base-dir <V3 Studio home>`).
6. **Check and repair the service**: With the updated `v3studio` CLI and the same `--base-dir`, check `v3studio service status --base-dir <V3 Studio home>`. If the service is stopped, disabled, or missing (including on Windows after disabling the Task Scheduler task), run `v3studio service install --base-dir <V3 Studio home>`. Once the service is running again, you can reconnect the V3 Studio SSH environments from step 1.
