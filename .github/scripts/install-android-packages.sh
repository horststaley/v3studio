#!/usr/bin/env bash
# Installs Android SDK packages: install-android-packages.sh <package>...
# A download can arrive damaged ("Archive is not a ZIP archive"), so it starts over, up to 3 times.
set -euo pipefail

sdkmanager="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
yes | "$sdkmanager" --licenses > /dev/null || true
for try in 1 2 3; do
  "$sdkmanager" --install "$@" > /dev/null && exit 0
  echo "Installing $* failed on try $try of 3."
  rm -rf "$ANDROID_HOME/.temp" "$ANDROID_HOME/.downloadIntermediates"
  sleep "$((try * 5))"
done
exit 1
