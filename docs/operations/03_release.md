# Release Runbook

V3 Studio releases are made by `.github/workflows/fork-release.yml`, on GitHub's own runners, with
no third-party build service. A release is a GitHub release on this repository with a `vX.Y.Z`
tag. There is one channel, stable: the fork makes no nightly or preview releases.

The workflow builds everything and leaves a **draft**. Nothing can install or update from it until
the owner has checked it, signed its `SHA256SUMS` with the release key on their own machine, and
published it. See [Release signing](./08_release-signing.md) for the key.

Upstream's `release.yml` and its other release workflows are still in the repository so that
upstream changes merge cleanly, but on the fork they start by hand only, and most stop at once
because they are gated to upstream's repository. Don't run them.

## What a release carries

| File                                                                     | For                                              |
| ------------------------------------------------------------------------ | ------------------------------------------------ |
| `V3-Studio-<version>-arm64.dmg`, `…-x64.dmg` (and `.zip`)                | macOS, Apple silicon and Intel                   |
| `V3-Studio-<version>-arm64.exe`, `…-x64.exe`                             | Windows installers                               |
| `V3-Studio-x86_64.AppImage`, `…-arm64.AppImage`, two `.deb` files        | Linux                                            |
| `v3studio-<version>-<platform>-<arch>.tar.gz` / `.zip` (five archives)   | the CLI, for `install.sh`, `install.ps1` and SSH |
| `v3studio-<version>-android.apk`, only once the Android key is set up    | Android                                          |
| `latest.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, `*.blockmap` | the desktop updater on Windows and Linux         |
| `SHA256SUMS`                                                             | checksums of every file above                    |
| `SHA256SUMS.sig`                                                         | the owner's signature, added after the build     |

There is no macOS x64 CLI archive: Node single executables don't run on Intel Macs. The x64
desktop app is Electron and isn't affected.

Every file also gets a GitHub build provenance attestation, which anyone can check with
`gh attestation verify <file> --repo horststaley/v3studio`. It shows which workflow built the file
from which commit. It doesn't replace the signature: installs and updates check the signature.

## Making a release

1. Make sure Fork CI has passed on the commit of `main` you want to ship. The workflow refuses any
   other branch, and any commit Fork CI hasn't passed on.
2. Start it, with a version that has no tag or release yet:

   ```sh
   gh workflow run fork-release.yml --repo horststaley/v3studio --ref main -f version=1.2.3
   ```

   It runs for about an hour. It builds the six desktop installers and five CLI archives, builds
   the APK and signs it with the fork's Android key, writes `SHA256SUMS` over every file, attests
   them, and creates the draft `v1.2.3` with notes generated from the merged pull requests.

   Until the Android key is set up (see [One-time setup](#one-time-setup)), the release leaves the
   APK out, and `SHA256SUMS` doesn't list it. The run's summary and the draft's notes say so.

3. Check the draft on the releases page: the files, and the notes, which you can edit.
4. Sign and publish it, on your own machine, from a checkout of `main`:

   ```sh
   scripts/sign-release.sh v1.2.3
   ```

   It shows the draft's `SHA256SUMS`, signs it after you answer `y`, uploads `SHA256SUMS.sig`, and
   prints the command that publishes the draft. Publishing creates the tag.

If the build fails, fix the cause on `main` and start again; no draft is made until every file is
built. To abandon a draft, delete it on the releases page (a draft has no tag to remove).

To check that a release builds without making one, start Fork CI by hand with `release_build`.
It builds every file of a `0.0.0` release into the run's artifacts only. It passes no secrets, so
it leaves the APK out, as a release does without the Android key; Fork CI's Android job builds the
APK on every change anyway:

```sh
gh workflow run fork-ci.yml --repo horststaley/v3studio --ref <branch> -f release_build=true
```

## Signing, platform by platform

The owner chose not to pay for code signing, so only the APK and `SHA256SUMS` are signed.

- **macOS:** the app is ad hoc signed, not with an Apple Developer ID, and isn't notarized. The
  first time, macOS refuses to open it; users allow it under System Settings → Privacy & Security
  → Open Anyway. An ad hoc signed app can't update itself (macOS's updater requires the new
  version to carry the same code signature), so macOS builds carry no update feed: the app says
  automatic updates aren't available, and users install each new version from the releases page.
- **Windows:** the installer is unsigned, so SmartScreen warns on first run (More info → Run
  anyway). The app updates itself from `latest.yml`, after checking the release's signature.
- **Linux:** the AppImage and the `.deb` update themselves from `latest-linux*.yml`, after
  checking the release's signature.
- **Android:** the APK is signed with the fork's key and isn't on Google Play. Releases carry it
  only once the key is set up. Users allow installs from unknown sources, and update by
  installing the next APK by hand or with an app such as Obtainium that watches this repository's
  releases. Android installs an update only when the same key signed it, and only with a higher
  `versionCode` (the build sets it from the commit's time).
- **iOS:** not released. The owner builds it on their own Mac with Xcode, signed with a free
  Apple ID, whose apps stop opening after 7 days until they are installed again. Joining the Apple
  Developer Program later would allow TestFlight, and signed Mac builds that update themselves.

## One-time setup

A release needs no repository secret. Four optional secrets hold the Android key:

- with all four set, releases carry the APK, signed with it;
- with none set, releases leave the APK out and say so;
- with only some set, the release build stops with an error naming the missing ones.

No secret holds the release key.

### The release key

See [Release signing](./08_release-signing.md).

### The Android signing key (optional)

Needed only for an APK in releases. On your own machine, make a keystore once and keep it: every
later APK must be signed with the same key, or Android refuses to update the app over the old
one.

```sh
keytool -genkeypair -v -keystore v3studio-android.keystore -storetype PKCS12 \
  -alias v3studio -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=V3 Studio"
```

`keytool` asks for a password. A PKCS12 keystore uses the same password for the key. Then give the
repository its four secrets (`gh secret set` asks for each value):

```sh
base64 < v3studio-android.keystore | tr -d '\n' |
  gh secret set ANDROID_KEYSTORE_BASE64 --repo horststaley/v3studio
gh secret set ANDROID_KEYSTORE_PASSWORD --repo horststaley/v3studio
gh secret set ANDROID_KEY_ALIAS --repo horststaley/v3studio --body v3studio
gh secret set ANDROID_KEY_PASSWORD --repo horststaley/v3studio
```

`ANDROID_KEY_PASSWORD` is the same password as `ANDROID_KEYSTORE_PASSWORD`. Back the keystore
and its password up offline, apart from each other. If it is lost, users must uninstall the app
and install the APK signed with a new key.

The secrets reach only the job that signs the APK, which runs none of the repository's code.

## Invariants kept from upstream

- **Standalone CLI archives and Node:** `engines.node` in the root `package.json` must stay exact,
  because Node single-executable builds reject a mismatch.
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is deliberately an old SQLite snapshot, to
  check forward migrations in packaged builds. Never regenerate it on schema changes.
- **Windows payload:** Windows packages the bundled server and its unpacked native modules in
  `resources/server.asar` (and `server.asar.unpacked`), and embeds the same-architecture Linux CLI
  archive as `resources/wsl-runtime.tar.gz` with a SHA-256 sidecar (`--wsl-runtime`). Avoid
  unpacking the whole package, which keeps NSIS's differential blockmaps small.
  `scripts/build-desktop-artifact.ts` checks the structure, native loading and WSL archive at
  build time.
