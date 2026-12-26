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
| `latest.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, `*.blockmap` | the desktop updater                              |
| `latest-mac.yml`, only once the Apple Developer ID is set up             | the desktop updater on macOS                     |
| `SHA256SUMS`                                                             | checksums of every file above                    |
| `SHA256SUMS.sig`                                                         | the owner's signature, added after the build     |

With the Developer ID set up, the DMGs have no `.blockmap`: they are notarized after they are
built, which changes them, and the macOS updater downloads the zip.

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

   It runs for about an hour. It builds the six desktop installers and five CLI archives, signs
   and notarizes the macOS builds with your Developer ID, builds the APK and signs it with the
   fork's Android key, writes `SHA256SUMS` over every file, attests them, and creates the draft
   `v1.2.3` with notes generated from the merged pull requests.

   Until the Android key is set up (see [One-time setup](#one-time-setup)), the release leaves the
   APK out, and `SHA256SUMS` doesn't list it. Until the Apple Developer ID is set up, the macOS
   builds are ad hoc signed, as before. The run's summary and the draft's notes say so.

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
It builds every file of a `0.0.0` release into the run's artifacts only. It signs nothing: it
leaves the APK out and builds macOS ad hoc signed, as a release does without the keys; Fork CI's
Android job builds the APK on every change anyway:

```sh
gh workflow run fork-ci.yml --repo horststaley/v3studio --ref <branch> -f release_build=true
```

## Signing, platform by platform

`SHA256SUMS`, the APK and, once the Apple Developer ID is set up, the macOS builds are signed.
Windows builds aren't.

- **macOS:** with the Developer ID set up, the app is signed with it and notarized, with the
  ticket stapled to the app and the DMG, so it opens without a warning. It updates itself from
  `latest-mac.yml`, after checking the release's signature as on Windows and Linux; macOS's updater
  also requires the new version to carry the same Developer ID. In-app browser passkeys stay off:
  they need a provisioning profile, which the release doesn't use. Without the Developer ID, the
  app is ad hoc signed and isn't notarized. The first time, macOS refuses to open it; users allow
  it under System Settings → Privacy & Security → Open Anyway. An ad hoc signed app can't update
  itself, so those builds carry no update feed: the app says automatic updates aren't available,
  and users install each new version from the releases page. An ad hoc signed install doesn't
  update to a signed one either: install the first signed release by hand.
- **Windows:** the installer is unsigned, so SmartScreen warns on first run (More info → Run
  anyway). The app updates itself from `latest.yml`, after checking the release's signature.
- **Linux:** the AppImage and the `.deb` update themselves from `latest-linux*.yml`, after
  checking the release's signature.
- **Android:** the APK is signed with the fork's key and isn't on Google Play. Releases carry it
  only once the key is set up. Users allow installs from unknown sources, and update by
  installing the next APK by hand or with an app such as Obtainium that watches this repository's
  releases. Android installs an update only when the same key signed it, and only with a higher
  `versionCode` (the build sets it from the commit's time).
- **iOS:** not released publicly. The `iOS TestFlight` workflow puts a build on TestFlight for
  your testers (see [TestFlight](#testflight)).

## One-time setup

A release needs no repository secret. Four optional secrets hold the Android key, and two GitHub
environments hold the Apple material. For each of the Android key and the Developer ID:

- with all of it set, releases sign with it;
- with none of it set, releases build without it and say so;
- with only some set, the release build stops with an error naming the missing pieces.

`APPLE_TEAM_ID` is a variable, not one of the Apple secrets, so with it alone the macOS builds are
ad hoc signed, as with none.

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

### Where the Apple material lives

Each Apple key lives in its own GitHub environment, and only the jobs that use it name that
environment:

| Environment        | Holds                                                     | Read by                                                       |
| ------------------ | --------------------------------------------------------- | ------------------------------------------------------------- |
| `apple-release`    | the Developer ID certificate and a Developer-role API key | the release's two macOS build jobs, and the check before them |
| `apple-testflight` | an Admin-role API key                                     | the `iOS TestFlight` workflow's one job                       |

Create both under Settings → Environments → New environment. In each, set **Deployment branches
and tags** to **Selected branches and tags** and add the rule `main`: a job running for any other
branch, a pull request among them, is then refused the environment. You can also add yourself as
a **required reviewer**, so each job waits for your approval before it gets the keys; a release
then asks for the check first, then for the two macOS builds, which start together.

GitHub gives a job in a called workflow an environment's secret only when the job names that
environment and every workflow on the way passes the secret, by name or with `secrets: inherit`;
otherwise the job gets an empty string, with no error. So `fork-release.yml` and
`release-build.yml` pass the five Apple secrets to the macOS jobs by name. In those callers, which
name no environment, the values are empty; only the jobs that name `apple-release` get the real
ones. `release-desktop.yml` names `apple-release` or nothing, never `apple-testflight`, and no
workflow calls `ios-testflight.yml`, so only its own job gets the Admin key. No workflow passes the
keys as inputs.

The keys go into temporary files only for the steps that use them, outside every path a cache
saves, and are deleted when those steps end; the certificate imported for the CLI archive stays in
a keychain of the job's own until the job's last step deletes it. Never set them as repository
secrets: every workflow can ask for those.

Your team ID, on the [Membership details](https://developer.apple.com/account#MembershipDetailsCard)
page, is public (every signed app carries it), so it is a variable, not a secret. Set it in each
environment:

```sh
gh variable set APPLE_TEAM_ID --env apple-release --repo horststaley/v3studio --body ABCDE12345
gh variable set APPLE_TEAM_ID --env apple-testflight --repo horststaley/v3studio --body ABCDE12345
```

### The Apple Developer ID (optional)

Needed only for signed, notarized macOS builds. It goes in `apple-release`.

1. **The certificate.** On your Mac, in Keychain Access, choose Keychain Access → Certificate
   Assistant → Request a Certificate From a Certificate Authority, and save the request to disk.
   In [Certificates](https://developer.apple.com/account/resources/certificates/list), add a
   **Developer ID Application** certificate from that request, download it and open it, so it
   joins your login keychain with its private key. In Keychain Access, under My Certificates,
   export "Developer ID Application: …" as a `.p12` file with a new password.
2. **The notarization key.** In App Store Connect, under Users and Access → Integrations → App
   Store Connect API → Team Keys, add a key with the **Developer** role, the least that notarizes.
   Download its `AuthKey_<key ID>.p8`; Apple lets you download it only once. Note its key ID, and
   the issuer ID above the list.
3. **The secrets.** `gh secret set` asks for each value you don't pipe in:

   ```sh
   base64 < DeveloperIDApplication.p12 | tr -d '\n' |
     gh secret set CSC_LINK --env apple-release --repo horststaley/v3studio
   gh secret set CSC_KEY_PASSWORD --env apple-release --repo horststaley/v3studio
   gh secret set APPLE_API_KEY --env apple-release --repo horststaley/v3studio < AuthKey_XXXXXXXXXX.p8
   gh secret set APPLE_API_KEY_ID --env apple-release --repo horststaley/v3studio
   gh secret set APPLE_API_ISSUER --env apple-release --repo horststaley/v3studio
   ```

   With `APPLE_TEAM_ID` above, that is all six. Delete the `.p12` and `.p8` files once they are
   backed up offline; the certificate's private key stays in your keychain.

Each macOS build job then imports the certificate into a keychain of its own, signs the app with
the hardened runtime, and has Apple notarize it. It signs the DMG, has Apple notarize that too and
staples the ticket to it. Before it uploads anything, it checks the DMG and the app in the DMG and
in the zip as a Mac that downloaded them would, and fails on any miss: `codesign --verify --deep
--strict` on the app, its team ID against `APPLE_TEAM_ID`, `spctl -a -vv` requiring "Notarized
Developer ID" for the app and the DMG, and `xcrun stapler validate`. The CLI archive for Apple
silicon is signed and notarized with them too. `SHA256SUMS` is written later, from the files as
uploaded, so it lists the signed ones.

The Developer ID certificate lasts five years. A new one from the same team keeps updates working;
replace `CSC_LINK` and `CSC_KEY_PASSWORD`. Revoke the API key in App Store Connect if it leaks; the
certificate's private key, if it leaks, by asking Apple to revoke the certificate.

### TestFlight

The `iOS TestFlight` workflow builds the iPhone app for the App Store on GitHub's macOS runner and
uploads it to TestFlight. It goes in `apple-testflight`, apart from the Mac release builds, because
its key needs the **Admin** role: Xcode signs through it, making the App Store provisioning
profiles and signing the upload with Apple's cloud-managed distribution certificate. No certificate
or profile is stored in the repository or in GitHub; what Xcode makes on the runner goes with it.
The Developer role can upload builds but not sign them this way.

The archive is made without the key and signed ad hoc, which needs no certificate, with each
target's entitlements from the project `expo prebuild` made: the App Group, push and keychain
group for the app, the App Group for the widgets and the share extension. Only the export signs
for the App Store, and takes those entitlements from the archive. It exports to a file first, and
[ios-testflight.py](../../.github/scripts/ios-testflight.py) checks the app and each extension
there: bundle ID, team, build number, that it can't be debugged, and every entitlement its target
asks for, push as `production`. If any is wrong, nothing is uploaded. Otherwise it exports again,
to App Store Connect: that second export is signed again from the same archive with the same key,
and isn't checked itself, since Xcode uploads it straight away.

Once:

1. In [Identifiers](https://developer.apple.com/account/resources/identifiers/list), make the
   app's identifiers by hand. Xcode doesn't register the widgets extension or the App Group through
   the key, and its export fails without them:
   1. Register an App ID with the bundle ID `io.github.horststaley.v3studio`.
   2. Register an App Group with the ID `group.io.github.horststaley.v3studio`.
   3. Register an App ID with the bundle ID `io.github.horststaley.v3studio.widgets`, and one with
      `io.github.horststaley.v3studio.sharing` if it isn't there yet.
   4. In each of the three App IDs (the app, `….widgets` and `….sharing`), enable App Groups and
      assign it the group. In the app and `….widgets`, enable Push Notifications too.

   These names come from `apps/mobile/app.config.ts`: the widgets plugin's `groupIdentifier`
   (`group.<bundle id>`), `bundleIdentifier` (`<bundle id>.widgets`) and
   `enablePushNotifications`, and the sharing plugin's `extensionBundleIdentifier`
   (`<bundle id>.sharing`) and `appGroupId` (`group.<bundle id>`). If any of them changes there,
   change these steps too.

2. In App Store Connect, under Apps, add a new iOS app with that bundle ID. Its name must be free on
   the App Store; testers see it in TestFlight. Any SKU will do.
3. Add a team key with the **Admin** role, as in step 2 above, and give `apple-testflight` its
   secrets:

   ```sh
   gh secret set APPLE_API_KEY --env apple-testflight --repo horststaley/v3studio < AuthKey_YYYYYYYYYY.p8
   gh secret set APPLE_API_KEY_ID --env apple-testflight --repo horststaley/v3studio
   gh secret set APPLE_API_ISSUER --env apple-testflight --repo horststaley/v3studio
   ```

4. In the app's TestFlight tab, add an internal testing group with yourself in it.

Then, for each build, from `main`, optionally with the version testers see:

```sh
gh workflow run ios-testflight.yml --repo horststaley/v3studio --ref main -f version=1.2.3
```

Its build number is the time of the run, so each upload's is higher than the last. Without any of
the four, the workflow stops naming the missing ones.

Signing the archive for real would take an Apple Development certificate, and each run starts on a
Mac without one, so Xcode would make another every time, its private key lost with the runner,
until Apple allowed no more. Earlier runs did make such certificates, named **Created via API**.
The workflow warns if a run made one after all. If a run fails because the account has the most
certificates of a type Apple allows, revoke unused ones of the type the log names, Apple Development
or Apple Distribution, in
[Certificates](https://developer.apple.com/account/resources/certificates/list) and run it again;
that doesn't affect builds already uploaded. Nothing revokes any by itself.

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
