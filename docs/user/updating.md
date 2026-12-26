# Updating V3 Studio

V3 Studio clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

With **Automatic update checks** on (see [Check for updates](#check-for-updates)), the desktop app downloads a release it finds for its current track in advance. Preparing an update leaves the app running. Choose when to install it, since restarting can interrupt work. Nightly builds can download several times a day. Servers running as a V3 Studio background service don't look for updates by themselves: they download one when you update them.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Check for updates

The desktop app doesn't look for a new release by itself: it looks when you press **Check for Updates** in **Settings → About** or **Check for a newer version** in the window shown when it could not start, switch the update track, or a paired device asks it to update. Turn on **Automatic update checks** there to have it look on GitHub shortly after it starts, every hour, and when your computer wakes. It installs a release only when you ask, and only one signed with this fork's release key; with automatic checks off, it downloads one only when you ask too. Setting `T3CODE_DISABLE_AUTO_UPDATE` turns its updater off entirely.

Agents are the same: **Settings → Maintenance → Provider update checks** is off by default, so the server doesn't ask npm, the agents' vendors or their package managers for newer versions by itself. Press **Check agents now** in **Settings → Providers** (on mobile, **Settings → Environments**, then the environment) to have it ask once, for each enabled, installed agent: the sidebar then marks one it found behind as outdated, and **Update now** and **Update all** appear for it. Until you check or turn the setting on, you get no notice of new agent versions or security fixes.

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

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments; they appear for a provider the server found a newer version of. With **Provider update checks** off, press **Check agents now** there first; each press checks once, and an update it finds stays offered until that agent's version changes. Each server checks for provider CLI updates through npm, the agents' vendors or the package manager that installed them (Homebrew, pnpm or Chocolatey, for example), using its own registry and proxy settings: in the background with the setting on, when you press **Check agents now**, and again when you update. Running chats keep using their current CLI until they end; new sessions pick up the new CLI automatically. Model lists come from the catalog bundled with your V3 Studio build and change only when you update V3 Studio.

Turn on **Automatically update provider CLIs** in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Update the mobile app by installing a new build. It takes no over-the-air updates: it runs only the code its build shipped.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the V3 Studio home directory.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside V3 Studio, since stopping the service closes V3 Studio's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends. On Linux:
  1. Stop the service: `systemctl --user stop v3studio`.
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default V3 Studio home: `mkdir -m 700 ~/v3studio-backup && cp ~/.v3studio/userdata/statev2.sqlite* ~/v3studio-backup/`. Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
  3. Run the command from the message (`v3studio update --yes --base-dir <V3 Studio home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that V3 Studio home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available (with automatic update checks off, press **Check for a newer version** first) or **Copy details** for a bug report.
