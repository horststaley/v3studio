# Release signing

Every V3 Studio release carries `SHA256SUMS.sig`: an SSH signature of its `SHA256SUMS` by the
owner's Ed25519 release key, in the `v3studio-release` namespace. Nothing installs or updates
without it:

- `scripts/install.sh` and `scripts/install.ps1` check it with `ssh-keygen -Y verify` before they
  download the archive.
- The SSH runner's remote script (`packages/ssh/src/tunnel.ts`) checks it on the remote host the
  same way.
- The server's pinned runtime, which `v3studio update`, server self-update and
  `v3studio service install` use, checks it in `apps/server/src/cloud/pinnedRuntime.ts`.
- The desktop updater checks it before electron-updater downloads anything
  (`apps/desktop/src/updates/DesktopReleaseVerifier.ts`). The signed `SHA256SUMS` must list the
  release's `latest*.yml`, and each file in the updater's newest offer must have its sha512 in
  one of them that is for the offered version. A download is refused when the app can't read that
  offer, or when the signed manifests are for another version.
  It also refuses an offer that names a web installer package (a `latest*.yml`'s `packages`),
  which the check doesn't cover and electron-updater would install from its cache unchecked; the
  app ships none, and electron-updater's own `disableWebInstaller` is set too.

The public key is built in, in three places that `scripts/install.test.ts` keeps equal:

- `RELEASE_SIGNING_PUBLIC_KEY` in `packages/shared/src/releaseSignature.ts`;
- `release_key` in `scripts/install.sh`;
- `$releaseKey` in `scripts/install.ps1`.

The key is `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKRK3Xtz4lA2le06CtlOhJ+BT4KXqAI5yNwIaJoK936l`, fingerprint
`SHA256:YGPn3Kiv47BMYkliYKMUlglWhIZnZm+AX3TIGkLlChM`. A build whose key is empty refuses every
release.

## Making the key (once)

On the owner's own machine, never in CI:

```sh
ssh-keygen -t ed25519 -C "V3 Studio release key" -f ~/.ssh/v3studio-release
```

Give it a passphrase. This writes the private key `~/.ssh/v3studio-release` and the public key
`~/.ssh/v3studio-release.pub`. Paste the `.pub` file's `ssh-ed25519 AAAA…` part (the comment can
go) into the three places above, in one PR.

The private key stays on the owner's machine. No repository secret holds it, and no workflow can
sign: a workflow, or anyone who takes over one, can build a release but cannot make installs accept
it.

Back up the private key and its passphrase offline, apart from each other: for example, the key on
an encrypted USB drive kept somewhere safe, and the passphrase in a password manager. **If the key
is lost, no release can be signed again.** Shipping a new key takes a release that the old key
signed, so after a loss every user has to reinstall by hand with new install scripts.

## Signing a release

The release workflow leaves each release as a draft with its `SHA256SUMS`. Check the draft, then:

```sh
scripts/sign-release.sh v1.2.3
```

The script downloads the draft's `SHA256SUMS`, shows it, and after a `y` signs it with
`~/.ssh/v3studio-release` (pass another key path as the second argument). It checks the signature
against the key in `scripts/install.sh`, uploads `SHA256SUMS.sig` to the draft, and prints the
command that publishes it. It needs `gh` signed in to an account that can edit the repository's
releases, and OpenSSH 8.1 or later.

A mirror (a managed policy's `feedUrl`, or `T3CODE_RELEASE_BASE_URL`) copies `SHA256SUMS.sig`
under `v<version>/` along with `SHA256SUMS`.

## Requirements this places on users

- Installing with `install.sh`, or onto an SSH host, needs `ssh-keygen` from OpenSSH 8.1 or later.
  macOS and current Linux distributions have it. A host that doesn't can install a matching
  `v3studio` on its `PATH` by hand, and the SSH runner uses that instead.
- `install.ps1` needs Windows' OpenSSH Client (`ssh-keygen`) at 8.1 or later. Windows installs the
  client by default, but some Windows 10 builds ship OpenSSH 7.7, which can't check signatures;
  their users need a newer OpenSSH (Win32-OpenSSH) first, and the installer says so.
