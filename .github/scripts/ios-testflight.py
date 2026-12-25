#!/usr/bin/env python3
"""Archives the iPhone app for TestFlight without a signing certificate, and checks the archive or its export.

  ios-testflight.py archive IOS_DIR ARCHIVE TEAM BUILD_NUMBER
  ios-testflight.py check-export IOS_DIR EXPORT_DIR TEAM BUILD_NUMBER

Signing the archive with a certificate would make a new Apple Development one on every run, and an
unsigned archive loses the entitlements the export signs with, so the archive is signed ad hoc with
each target's own. Both commands check the app and every extension against the Xcode project that
`expo prebuild` made in IOS_DIR: bundle ID, build number and entitlements; the export, also its team
and that it can't be debugged.
"""

import json
import os
import pathlib
import plistlib
import re
import subprocess
import sys


def fail(message):
    print(f"::error::{message}", flush=True)
    sys.exit(1)


def only(paths, what):
    found = sorted(paths)
    if len(found) != 1:
        fail(f"Expected one {what}, found {len(found)}.")
    return found[0]


def project_targets(ios_dir, team):
    """Each app and extension target's bundle ID, with the entitlements it asks for as signing fills them in."""
    project = only(ios_dir.glob("*.xcodeproj"), "Xcode project")
    settings = subprocess.run(
        ["xcodebuild", "-project", str(project), "-alltargets", "-configuration", "Release", "-showBuildSettings", "-json"],
        check=True, capture_output=True, text=True,
    ).stdout
    targets = {}
    for target in json.loads(settings):
        values = target["buildSettings"]
        if values.get("WRAPPER_EXTENSION") not in ("app", "appex"):
            continue
        entitlements = {}
        if values.get("CODE_SIGN_ENTITLEMENTS"):
            text = (pathlib.Path(values["SRCROOT"]) / values["CODE_SIGN_ENTITLEMENTS"]).read_text()
            text = text.replace("$(AppIdentifierPrefix)", f"{team}.").replace("$(TeamIdentifierPrefix)", f"{team}.")
            if "$(" in text:
                fail(f"{values['CODE_SIGN_ENTITLEMENTS']} has a build setting that this script doesn't fill in.")
            entitlements = plistlib.loads(text.encode())
        targets[values["PRODUCT_BUNDLE_IDENTIFIER"]] = entitlements
    return targets


def problems(bundle_id, version, entitlements, signed_team, wanted, team, build, exported):
    """What is wrong with one app or extension, given what its target asks for."""
    found = [] if version == build else [f"its build number is {version}, not {build}"]
    for key, value in wanted.items():
        if exported and key == "aps-environment":
            value = "production"
        have = entitlements.get(key)
        if isinstance(value, list):
            missing = [item for item in value if item not in (have if isinstance(have, list) else [])]
            if missing:
                found.append(f"{key} lacks {missing}")
        elif have != value:
            found.append(f"{key} is {have!r}, not {value!r}")
    if exported:
        if entitlements.get("application-identifier") != f"{team}.{bundle_id}":
            found.append(f"its application-identifier is {entitlements.get('application-identifier')!r}")
        if entitlements.get("com.apple.developer.team-identifier") != team or signed_team != team:
            found.append(f"it is signed for team {signed_team}, not {team}")
        if entitlements.get("get-task-allow"):
            found.append("it can be debugged (get-task-allow)")
    return found


def check(app, targets, team, build, exported):
    where = "export" if exported else "archive"
    seen, bad = set(), []
    for bundle in [app, *sorted(app.glob("PlugIns/*.appex")), *sorted(app.glob("Extensions/*.appex"))]:
        info = plistlib.loads((bundle / "Info.plist").read_bytes())
        bundle_id, version = info.get("CFBundleIdentifier"), info.get("CFBundleVersion")
        if bundle_id not in targets:
            bad.append(f"{bundle.name} is {bundle_id}, which no target of the project builds")
            continue
        seen.add(bundle_id)
        details = subprocess.run(["codesign", "-dv", str(bundle)], capture_output=True, text=True).stderr
        dump = subprocess.run(["codesign", "-d", "--entitlements", "-", "--xml", str(bundle)], capture_output=True).stdout
        entitlements = plistlib.loads(dump) if dump.strip() else {}
        signed_team = (re.search(r"^TeamIdentifier=(.*)$", details, re.M) or [None, None])[1]
        print(f"{bundle.name} ({bundle_id}, build {version}): {json.dumps(entitlements, sort_keys=True, default=str)}")
        if not exported and "Signature=adhoc" not in details:
            bad.append(f"{bundle.name} is not signed ad hoc")
        bad += [f"{bundle.name}: {p}" for p in problems(bundle_id, version, entitlements, signed_team, targets[bundle_id], team, build, exported)]
    bad += [f"{bundle_id} is not in the {where}" for bundle_id in sorted(set(targets) - seen)]
    if exported and subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app)]).returncode != 0:
        bad.append(f"{app.name}'s signature doesn't verify")
    if bad:
        fail(f"The {where} is wrong, so nothing is uploaded: " + "; ".join(bad))
    print(f"The {where}'s app and extensions are as the project asks.")


def sign_ad_hoc(app, targets, work):
    """Signs every nested framework and library, then each extension and the app with its target's entitlements."""
    nested = [p for p in app.rglob("*") if p.suffix in (".framework", ".dylib")]
    for path in sorted(nested, key=lambda p: -len(p.parts)):
        subprocess.run(["codesign", "-f", "-s", "-", str(path)], check=True)
    for bundle in [*sorted(app.glob("PlugIns/*.appex")), *sorted(app.glob("Extensions/*.appex")), app]:
        bundle_id = plistlib.loads((bundle / "Info.plist").read_bytes())["CFBundleIdentifier"]
        file = work / f"{bundle_id}.entitlements"
        file.write_bytes(plistlib.dumps(targets.get(bundle_id, {})))
        subprocess.run(["codesign", "-f", "-s", "-", "--entitlements", str(file), str(bundle)], check=True)


def archive(ios_dir, archive_path, team, build):
    workspace = only(ios_dir.glob("*.xcworkspace"), "Xcode workspace")
    targets = project_targets(ios_dir, team)
    mode = os.environ.get("GEN174_MODE", "xcode")
    signing = (
        ["CODE_SIGNING_ALLOWED=NO"]
        if mode == "codesign"
        else ["CODE_SIGN_STYLE=Manual", "CODE_SIGN_IDENTITY=-", "PROVISIONING_PROFILE_SPECIFIER=", "AD_HOC_CODE_SIGNING_ALLOWED=YES"]
    )
    subprocess.run(
        ["xcodebuild", "archive", "-workspace", str(workspace), "-scheme", workspace.stem, "-configuration", "Release",
         "-destination", "generic/platform=iOS", "-archivePath", str(archive_path), "-quiet",
         f"DEVELOPMENT_TEAM={team}", *signing],
        check=True,
    )
    app = only((archive_path / "Products/Applications").glob("*.app"), "app in the archive")
    if mode == "codesign":
        sign_ad_hoc(app, targets, archive_path.parent)
    check(app, targets, team, build, exported=False)


def check_export(ios_dir, export_dir, team, build):
    ipa = only(export_dir.glob("*.ipa"), "IPA in the export")
    unpacked = export_dir / "unpacked"
    subprocess.run(["ditto", "-x", "-k", str(ipa), str(unpacked)], check=True)
    app = only(unpacked.glob("Payload/*.app"), "app in the IPA")
    check(app, project_targets(ios_dir, team), team, build, exported=True)


if __name__ == "__main__":
    commands = {"archive": archive, "check-export": check_export}
    if len(sys.argv) != 6 or sys.argv[1] not in commands:
        fail(__doc__.strip().splitlines()[2].strip())
    ios, path, team_id, build_number = pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), sys.argv[4], sys.argv[5]
    commands[sys.argv[1]](ios.resolve(), path.resolve(), team_id, build_number)
