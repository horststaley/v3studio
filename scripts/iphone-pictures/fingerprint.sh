#!/bin/bash
# Prints the fingerprint of the iPhone app's native parts in the checkout this file is in: the same
# on GitHub's runner, which names the simulator build by it, and here, which looks the build up.
set -euo pipefail
cd "$(dirname "$0")/../../apps/mobile"
export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1
# The options are scripts/mobile-native-client.ts's, without the files that the Markdown library's
# install script downloads: a failed download there only warns. The versions it pins still count.
node --eval "
const f = require('expo/fingerprint');
f.createFingerprintAsync(process.cwd(), {
  platforms: ['ios'],
  silent: true,
  ignorePaths: [
    'android/**',
    'ios/**',
    '**/react-native-enriched-markdown/ios/vendor/**',
    '**/react-native-enriched-markdown/cpp/highlight/vendor/**',
  ],
  sourceSkips: f.DEFAULT_SOURCE_SKIPS | f.SourceSkips.ExpoConfigExtraSection,
}).then(
  ({ hash }) => console.log(hash),
  (error) => { console.error(error); process.exitCode = 1; },
);" | tail -n 1 | grep -xE '[0-9a-f]{40,64}'
