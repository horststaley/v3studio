# Managed policy

A managed policy lets an administrator set defaults, lock settings, and restrict capabilities (such as maximum permission mode, allowed providers, or remote access) for every user on a machine. The V3 Studio server enforces the policy for all connected clients (desktop, web, and mobile).

## Roll out a policy

1. Author a JSON policy (see [Write a policy](#write-a-policy)). Do **not** include secrets—all local users can read the policy.
2. Validate it: `v3studio policy check policy.json`.
3. Deploy via MDM/GPO or a file to [one supported location](#where-the-policy-goes).
4. Restart V3 Studio on the machine (policies load at startup only).
5. Verify with `v3studio policy show`.

## Write a policy

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "supportUrl": "https://it.example.com/v3studio",
  "settings": {
    "defaultRuntimeMode": { "value": "approval-required", "locked": false },
    "enableAgentBrowserAccess": { "value": false, "locked": true }
  },
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop", "local-browser"]
  }
}
```

`schemaVersion` and `organization` are required. Locked controls display your organization name and optional `supportUrl` in Settings.

## Where the policy goes

Use **one** source per machine (having both a native policy and a policy file prevents V3 Studio from starting):

| OS          | Native policy                                                               | Policy file (admin-writable only)                   |
| ----------- | --------------------------------------------------------------------------- | --------------------------------------------------- |
| **macOS**   | Device configuration profile for `io.github.horststaley.v3studio`           | `/Library/Application Support/V3Studio/policy.json` |
| **Windows** | GPO template or `Policy` (`REG_SZ`) under `HKLM\SOFTWARE\Policies\V3Studio` | `C:\Program Files\V3Studio\policy.json`             |
| **Linux**   | —                                                                           | `/etc/v3studio/policy.json`                         |

- **macOS profile**: Generate `macos/v3studio.mobileconfig` with `v3studio policy templates <dir> --policy policy.json` (or `plutil -convert xml1 -o io.github.horststaley.v3studio.plist policy.json`). Deploy as a single device profile (profiles cannot represent `null`; use a policy file if needed).
- **Windows GPO**: Generate `windows/v3studio.admx` and `windows/en-US/v3studio.adml` with `v3studio policy templates <dir>`, import into `PolicyDefinitions`/Intune under **Computer Configuration → Administrative Templates → V3 Studio**, set **Organization**, run `gpupdate /target:computer /force`, and restart V3 Studio.
- **Windows registry**: Set `Policy` (`REG_SZ`) to single-line JSON (do not mix with GPO template values).

## Host the policy remotely

Deploy a pointer once, then change the policy by replacing one file on a web server:

1. Create a signing key: `openssl genpkey -algorithm ed25519 -out key.pem`, then `openssl pkey -in key.pem -pubout`. Keep `key.pem` private.
2. Sign the policy and publish the result at an `https` URL that needs no sign-in and does not redirect: `v3studio policy sign policy.json --key key.pem --url https://it.example.com/t3.jwt > t3.jwt`.
3. Deploy this pointer in any location above, except the Windows GPO template: use the registry `Policy` value or the policy file there. It cannot hold `settings` or `limits` of its own. `v3studio policy check` on the pointer confirms that the published policy works.

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "remote": {
    "url": "https://it.example.com/t3.jwt",
    "publicKeys": ["-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"]
  }
}
```

V3 Studio downloads the policy every time it starts. If it cannot download or use it, it applies the last copy that worked. With no such copy, it **refuses to start**, so make sure each machine can reach the URL the first time.

To start without restrictions in that case instead, add `"required": false` to `remote`. Do not use this when the policy is a security control: the saved copy is in the user's home folder, so a user who deletes it and blocks the URL gets around the policy.

V3 Studio also accepts any earlier policy you signed for the same URL. To retire one, sign with a new key and remove the old key from the pointer.

To change the signing key, deploy both public keys in `publicKeys`, publish a policy signed with the new key, then remove the old one. Versions without remote policy support refuse to start with a pointer, so update V3 Studio first.

## Check what the server loaded

Run `v3studio policy show` as the user running V3 Studio to inspect the installed policy, fingerprint, and whether the running server has loaded it. After any policy change or removal, restart the desktop app or run `v3studio service restart`. Removing a policy restores the user's own saved settings.

> Note: V3 Studio **refuses to start** if a policy is unreadable, invalid, uses unknown keys from a newer version, or conflicts with another policy source. Always validate with `v3studio policy check` and upgrade V3 Studio before deploying newer keys.

## Settings

Run `v3studio policy settings` to list every manageable path from `settings.json` and its default.

- `"locked": false` sets a default (users can override).
- `"locked": true` enforces the value across Settings and project overrides.

Key constraints:

- Lock `worktreeCleanup` together with `storageCleanup` worktree rules.
- `observability` (OTLP endpoints) cannot be managed by policy.
- Manage `idleCompaction` (not legacy `compactIdleThreads`).
- Lock `providerInstances.<id>` as a whole, or pin per-driver fields under [`limits.providers.instances`](#providers).
- A locked object also locks the fields you leave out, at their defaults. This includes fields a later version adds.

## Limits

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop"],
    "webhookTasks": false,
    "browserCookieImport": false,
    "previewTunnel": false,
    "worktreeLayoutCommands": false,
    "providers": {
      "allowedDrivers": ["claudeAgent", "codex"],
      "instances": {
        "claudeAgent": {
          "locked": true,
          "environment": [{ "name": "CLAUDE_CODE_USE_BEDROCK", "value": "1" }]
        }
      }
    },
    "updates": { "mode": "auto", "feedUrl": "https://updates.example.com/t3code/" }
  }
}
```

### Permission modes

`maxRuntimeMode` caps all threads (`approval-required`, `auto-accept-edits`, `auto`, or `full-access`). Threads above the cap cannot run until lowered.

When `maxRuntimeMode` is set, users cannot modify provider launch settings (`binaryPath`, `launchArgs`, config home, or env vars)—pin required values (including absolute `binaryPath`s so user `PATH` entries can't shadow them) in `providers.instances`. Leave `acpRegistry` out of `allowedDrivers` if you don't want users adding arbitrary ACP Registry agents.

### Clients

`clients` allows any subset of `desktop`, `local-browser`, and `remote` (keep `desktop` on desktop machines).

- Omitting `remote` restricts the server to loopback, revokes paired devices, disables LAN and Tailscale Serve, and refuses startup if a Tailscale Serve route still forwards to V3 Studio (or if a legacy service has LAN enabled—run `v3studio up --no-lan`).
- `"connect"` turned off upstream T3 Code's T3 Connect. V3 Studio has no T3 Connect, so the key changes nothing, and `v3studio policy templates` offers no control for it.

### Other capabilities

- `webhookTasks: false`: Disables scheduled-task and workflow webhooks.
- `browserCookieImport: false`: Disables importing cookies from other browsers.
- `previewTunnel: false`: Disables remote `localhost` tunneling and port forwarding (streams tabs instead).
- `worktreeLayoutCommands: false`: Disables `t3.json` `worktreeLayout` `create`/`remove` commands.
- `linkedEnvironments: false`: Disables [linked environments](remote-access.md), including existing links: V3 Studio stops reading, waiting on, or interrupting threads through them and stops checking whether linked machines are reachable. Users can still unlink and revoke access. Policies that lock the older `linkedEnvironmentsEnabled` setting to `false` keep working and mean the same.
- `mcpGateway: false`: Leaves [MCP](tools.md) sign-in to the agents, and starts V3 Studio's command servers with every Claude session. Locking the `mcpGatewayEnabled` setting to `false` means the same.
- `telemetry`: Accepted so older policy files still load, and ignored. V3 Studio collects no telemetry; see [Telemetry and diagnostics](./telemetry.md).

### Providers

- `providers.allowedDrivers`: Whitelist of driver IDs (`codex`, `claudeAgent`, `cursor` (Grok Build), `opencode`, `githubCopilot`, `antigravity`, `fx`, `kiro`, `pi`, `muse`, `acpRegistry`).
- `providers.instances`: Sets or locks (`"locked": true`) fields across all instances of a driver (e.g., Bedrock/gateway env vars, `binaryPath`, `launchArgs`). Locking `codex` (or using `maxRuntimeMode`) disables ChatGPT-managed Codex; locking `opencode` disables external `serverUrl`.

### Updates

- `mode`: `"auto"` or `"off"` (when updates are managed externally).
- `feedUrl`: Custom update mirror matching GitHub Release layout (`latest*.yml` and installers at root; `v3studio-*` archives, `SHA256SUMS` and `SHA256SUMS.sig` under `v<version>/`). Copy the release's files unchanged: the desktop app and server download only what the V3 Studio release key signed.
- `allowNightly: false`: Disables the nightly channel.

## What a policy does not cover

- **Provider CLIs**: Restrict underlying CLIs with their own managed settings (e.g., Claude Code managed settings).
- **WSL**: Managed Windows desktop disables its WSL environment; a server started manually inside WSL reads `/etc/v3studio/policy.json` in that distro.
- **Local admins / port forwarding**: Administrators can modify policies or V3 Studio binaries, and users can still port-forward loopback sockets with external tools. Use OS/MDM controls for binary integrity and network isolation.
