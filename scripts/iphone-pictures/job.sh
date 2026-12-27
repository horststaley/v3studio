#!/bin/bash
# What runs inside the container, as an ordinary user with no capabilities. pictures.sh starts it.
set -euo pipefail

grep -qE '^CapBnd:\s+0+$' /proc/self/status || { echo "Capabilities are left; stopping." >&2; exit 1; }
mkdir -p "$HOME"

# The iPhone Duo runs on a build of iOS 27.2 of its own.
RUNTIMES=(24B8117 24B91016s)

say() { echo "== $*" >&2; }

# A device started once to its home screen, then kept as the saved state each run copies.
save() { # SAVED-STATE WAIT-COMMAND CREATE-OPTIONS...
  local saved=$1 wait=$2 new=new-$1 prepared
  shift 2
  x86sim device delete "$new" --stop > /dev/null 2>&1 || true
  if [ -f "$X86SIM_DATA/var/saved/$saved/saved.json" ]; then
    x86sim saved restore "$saved" "$new"
    prepared=true
  else
    say "making the $saved device"
    x86sim device create "$@" "$new"
    prepared=false
  fi
  if [ "$saved" = mac ]; then
    x86sim gpu "$new" set nvidia
  else
    # Named, since each phone runs on an iOS build of its own. Only what is missing is translated.
    say "translating the $saved phone's iOS ahead of time"
    x86sim aot --device "$new" update
  fi
  if [ "$prepared" = false ]; then
    x86sim start "$new" --wait 600
    "$wait" "$new"
    x86sim stop "$new"
    x86sim saved save "$new" "$saved"
  fi
  x86sim device delete "$new"
}

phone_home() { x86sim --phone "$1" wait home 900; }

mac_home() {
  for _ in $(seq 180); do
    if x86sim aot sim status | grep -w -- "$1" | grep -qw home; then return; fi
    sleep 5
  done
  echo "The Mac did not reach its login screen in 15 minutes." >&2
  return 1
}

setup_phones() {
  local runtime
  for runtime in "${RUNTIMES[@]}"; do
    compgen -G "$X86SIM_DATA/runtimes/*-$runtime-arm64/RuntimeRoot" > /dev/null && continue
    say "downloading iOS build $runtime from Apple"
    x86sim runtime fetch "$runtime"
  done
  save pro phone_home --model "iPhone 17 Pro"
  save duo phone_home --model "iPhone Duo"
}

setup_mac() {
  say "downloading macOS from Apple"
  x86sim firmware fetch MacBookAir10,1
  save mac mac_home --retail --model "MacBook Air (M1) (retail)"
}

# Unpacks the commit from stdin, with this folder in place of its own, and prints its fingerprint.
prepare() {
  rm -rf /sim/tree /sim/app /sim/out
  mkdir -p /sim/tree /sim/out
  tar x -C /sim/tree
  rm -rf /sim/tree/scripts/iphone-pictures
  cp -r /opt/pictures /sim/tree/scripts/iphone-pictures
  cd /sim/tree
  say "installing the commit's packages"
  VP_GIT_HOOKS=0 pnpm_config_store_dir=/sim/pnpm-store pnpm install --frozen-lockfile \
    --filter '@t3tools/mobile...' --filter 't3...' --filter '@t3tools/scripts...' >&2
  scripts/iphone-pictures/fingerprint.sh
}

unpack_app() {
  rm -rf /sim/app
  mkdir -p /sim/app
  unzip -q /in/app.zip -d /sim/app
  # GitHub zips an artifact again, the app's own zip inside.
  if compgen -G "/sim/app/*.zip" > /dev/null; then unzip -q /sim/app/*.zip -d /sim/app; fi
  ls -d /sim/app/*.app
}

check() { # COMMIT BUILD-COMMIT
  local app
  app=$(unpack_app)
  cd /sim/tree/apps/mobile
  say "building the commit's JavaScript"
  rm -rf "$app/main.jsbundle" "$app/assets"
  export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1
  CI=1 NODE_ENV=production NODE_OPTIONS=--max-old-space-size=6000 ./node_modules/.bin/expo export:embed \
    --platform ios --dev false --minify true --entry-file index.ts --max-workers 4 \
    --bundle-output "$app/main.jsbundle" --assets-dest "$app"
  # The app reads its version and variant from here; Xcode's build wrote those of its own commit.
  NODE_ENV=production node node_modules/expo-constants/scripts/getAppConfig.js "$PWD" "$app/EXConstants.bundle"
  cd /sim/tree
  exec node scripts/iphone-pictures/check.ts --app "$app" --out /sim/out --commit "$1" --build "$2"
}

# The simulated Mac has no accessibility to press by: places are fractions of its screen.
mac() {
  local app mac=run-mac kernel applications
  rm -rf /sim/out
  mkdir -p /sim/out
  app=$(unpack_app)
  on_mac() { x86sim --phone "$mac" "$@"; }
  click() { on_mac pointer at "$1" "$2"; on_mac pointer click left; }
  shot() {
    on_mac wait still 10 > /dev/null || true
    # Right after a start the first tries find no screen yet.
    for _ in 1 2 3 4 5; do on_mac screenshot "/sim/out/$1.png" --fresh=1500 && return; sleep 3; done
    return 1
  }
  trap 'x86sim device delete run-mac --stop > /dev/null 2>&1 || true' EXIT
  x86sim device delete "$mac" --stop > /dev/null 2>&1 || true
  x86sim saved restore mac "$mac"
  say "starting the Mac"
  x86sim start "$mac" --wait 600
  mac_home "$mac"
  # The password of x86Sim's built-in account, which its login screen shows; 40 is Return.
  on_mac type darwin
  on_mac key 40
  sleep 20
  # No program can be started on this Mac from outside, so Terminal opens the app.
  kernel=$(pgrep -f '^[^ ]*ikernel' | head -n 1)
  applications=$X86SIM_DATA/var/device-a64-$mac/root/Users/darwin/Applications
  # shellcheck disable=SC2016 # The inner shell expands these.
  nsenter -t "$kernel" -U -m --preserve-credentials \
    sh -c 'mkdir -p "$1" && cp -a "$2" "$1/V3 Studio.app"' sh "$applications" "$app"
  click 0.431 0.941
  sleep 9
  on_mac type 'open ~/Applications/V3*'
  on_mac key 40
  sleep 25
  shot 1-welcome
  click 0.663 0.745
  sleep 5
  shot 2-main
  click 0.089 0.857
  sleep 5
  shot 3-settings
}

case ${1:-} in
  setup-phones) setup_phones ;;
  setup-mac) setup_mac ;;
  prepare) prepare ;;
  check) shift; check "$@" ;;
  mac) mac ;;
  *) echo "job.sh: no job ${1:-}" >&2; exit 2 ;;
esac
