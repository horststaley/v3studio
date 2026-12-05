# T3 Connect (removed)

V3 Studio has no T3 Connect (GEN-33). No build or server can turn it on, whatever settings it's given, so there
is nothing to set up: no relay, Clerk instance, push credentials or passkey domains.

## How it stays off

- **Builds:** `scripts/lib/public-config.ts` drops `T3CODE_RELAY_URL`, `VITE_T3CODE_RELAY_URL` and every
  `T3CODE_`, `VITE_` and `EXPO_PUBLIC_` Clerk setting from what every build reads, whether it comes from the
  environment, `.env` or `.env.local`, and takes them out of the build process's own environment. The server,
  web, desktop and mobile builds all read their settings through it. `.env.example` holds no values.
- **Servers:** `apps/server/src/cloud/publicConfig.ts` makes the relay URL and CLI sign-in settings always fail,
  so a server reads neither from its environment. The running server's managed policy carries
  `connectRemoved: true` (`apps/server/src/policy/ManagedPolicy.ts`), which makes `allowsConnect` false
  whatever the policy file says: a link stored from before is removed at startup without contacting anyone,
  linking is refused, no connector or `cloudflared` is installed or started, and Connect-paired sessions are
  revoked. The CLI has no `connect` command.
- **Desktop:** the app's Content Security Policy allows no scripts from Clerk or Cloudflare's Turnstile.
- **Repository:** the relay service (`infra/relay`) and the workflows that deployed or previewed it
  (`deploy-relay.yml`, `relay-preview.yml`, `relay-preview-cleanup.yml`) or gave upstream's macOS previews
  Connect's settings (`desktop-macos-preview.yml`, `desktop-macos-preview-publish.yml`) are deleted, and the
  upstream sync keeps them out ([07](./07_upstream-sync.md)).

T3 Connect's own code stays in the source, unused, so upstream's changes keep merging. The privacy check fails
if any of the above is undone ([06](./06_upstream-sync-privacy-review.md)).

## Testing

Tests that drive T3 Connect's code do so with it allowed: `ManagedPolicy.layerTest` and `fromDocument` leave
`connectRemoved` unset, and `makeRelayUrlConfig` and `makeCloudCliOAuthConfig` in
`apps/server/src/cloud/publicConfig.ts` build the settings a test needs. `apps/server/src/cloud/connectRemoved.test.ts`
checks the production layer and settings say no.
