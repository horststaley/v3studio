#!/usr/bin/env bash
# Checks the browser image on the machine that runs the boxes, as the boxes' user, without
# touching the images, boxes or config in use: it builds the builder image and the browser image
# on it into a podman store of its own, in a folder of its own, starts a box with the launcher's
# options (as src/podman.rs builds them, less the checkout and the proxy socket, which Fork CI's
# image test covers), and removes all of it when it ends, passed or not.
#
#   sudo -u loop-agent -H bash loop/boxes/tests/browser-vm.sh [PICTURES_DIR]
#
# Run it from a checkout of the commit to check, readable by that user. With PICTURES_DIR, the
# self-test's four pictures are copied there. It prints each check, and exits 0 only if all pass.

set -uo pipefail

boxes="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
# Made absolute before the script moves to the checkout.
pictures_out="${1:-}"
if [ -n "$pictures_out" ]; then
  mkdir -p "$pictures_out" && pictures_out="$(cd "$pictures_out" && pwd)" || exit 1
fi
work="$(mktemp -d "${TMPDIR:-/var/tmp}/loop-box-browser-check.XXXXXX")" || exit 1
work="$(cd "$work" && pwd)" || exit 1
name="loop-box-browser-check-$$"
store=(--root "$work/storage" --runroot "$work/run" --storage-driver overlay)
plain="localhost/$name:builder"
browser="localhost/$name:builder-browser"
failures=0

pod() { podman "${store[@]}" "$@"; }

cleanup() {
  pod rm --force --all > /dev/null 2>&1 || true
  pod rmi --force --all > /dev/null 2>&1 || true
  # The store's files belong to the user's subordinate ids: remove them from inside its namespace.
  podman unshare rm -rf "$work" > /dev/null 2>&1 || rm -rf "$work"
}
trap cleanup EXIT

check() {
  if [ "$1" = 0 ]; then
    echo "ok - $2"
  else
    echo "not ok - $2"
    failures=$((failures + 1))
  fi
}

# The launcher's options for a box (src/podman.rs), with a shell for the program.
boxed() {
  pod run --rm --interactive --init --name "$name-$1" --pull=never \
    --network=none --userns=keep-id --user "$(id -u):$(id -g)" \
    --cap-drop=all --security-opt=no-new-privileges --read-only \
    --tmpfs=/home/box:rw,nosuid,nodev,mode=1777 --env=HOME=/home/box \
    --memory=16384m --memory-swap=16384m --pids-limit=4096 --timeout=600 \
    --entrypoint=/bin/sh "$2" -c "$3"
}

echo "# building in $work, as $(id -un)"
cd "$boxes" || exit 1
pod build --quiet --build-arg ROLE=builder -f image/Containerfile -t "$plain" . > /dev/null
check $? "builds the builder image"
pod build --quiet --build-arg "BOX=$plain" -f image/browser/Containerfile -t "$browser" . > /dev/null
check $? "builds the browser image on it"
[ "$failures" = 0 ] || exit 1

# shellcheck source=SCRIPTDIR/../image/browser/pins
. image/browser/pins
said="$(boxed version "$browser" 'box-browser --version')"
[ "$said" = "box-browser: Playwright $PLAYWRIGHT_VERSION, Chrome headless shell $CHROME_VERSION" ]
check $? "the browser image has the pinned Playwright and Chrome: $said"

said="$(boxed plain "$plain" 'command -v box-browser || test -e /usr/local/lib/box-browser || echo plain')"
[ "$said" = plain ]
check $? "the builder image has no browser"

# shellcheck disable=SC2016 # $HOME is the box's, expanded in the box.
boxed selftest "$browser" 'box-browser selftest >&2 && tar -C "$HOME/pictures" -cf - .' \
  > "$work/pictures.tar"
check $? "box-browser selftest passes in a box"
# The box must start and curl run, so a box that never started doesn't pass for a wall.
for url in http://1.1.1.1/ https://example.com/; do
  said="$(boxed outside "$browser" \
    "curl -sS --noproxy '*' --max-time 10 -o /dev/null $url 2> /dev/null; echo \"curl \$?\"")"
  [ -n "$said" ] && [ "$said" != "curl 0" ] && [ "${said#curl }" != "$said" ]
  check $? "the box's shell can't reach $url ($said)"
done

if [ -n "$pictures_out" ]; then
  tar -C "$pictures_out" -xf "$work/pictures.tar"
  check $? "copies the self-test's pictures to $pictures_out"
fi

if [ "$failures" = 0 ]; then
  echo "all passed"
else
  echo "$failures failed"
  exit 1
fi
