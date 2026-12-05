#!/usr/bin/env bash
# Builds the network-log helper APK with the SDK's own tools, no Gradle: build-netlog.sh <out.apk>.
set -euo pipefail

out="$(realpath -m "$1")"
src="$(cd "$(dirname "$0")/netlog" && pwd)"
platform="$(find "$ANDROID_HOME/platforms" -maxdepth 1 -name 'android-[0-9]*' | sort -V | tail -n 1)"
tools="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
test -f "$platform/android.jar" && test -x "$tools/d8"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/classes" "$work/dex"
javac --release 8 -nowarn -classpath "$platform/android.jar" -d "$work/classes" \
  "$src"/src/com/example/netlog/*.java
"$tools/d8" --release --min-api 30 --lib "$platform/android.jar" --output "$work/dex" \
  "$work"/classes/com/example/netlog/*.class
"$tools/aapt2" compile --dir "$src/res" -o "$work/res.zip"
"$tools/aapt2" link -o "$work/unaligned.apk" -I "$platform/android.jar" \
  --manifest "$src/AndroidManifest.xml" --min-sdk-version 30 --target-sdk-version 34 \
  --debug-mode "$work/res.zip"
(cd "$work/dex" && zip -q "$work/unaligned.apk" classes.dex)
"$tools/zipalign" -f 4 "$work/unaligned.apk" "$work/aligned.apk"
keytool -genkeypair -keystore "$work/debug.keystore" -storepass android -keypass android \
  -alias netlog -keyalg RSA -validity 1 -dname CN=netlog > /dev/null 2>&1
"$tools/apksigner" sign --ks "$work/debug.keystore" --ks-pass pass:android \
  --out "$out" "$work/aligned.apk"
echo "Built $out"
