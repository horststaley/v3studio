#!/usr/bin/env bash
# Tries ../packages.sh for real, with rootless podman and Ubuntu's archive, as the boxes' user:
#
#   ./packages.sh [STANDARD]
#
# STANDARD is an image named by its digest, or left out the one the box images are built from. It
# builds a workspace for gtk-app beside this file and runs that app's tests in it, started as a box is.
# It removes the images it made. Not while v3studio-project builds one.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
packages=$here/../packages.sh
standard=${1:-$(sed -n 's/^ARG BASE=//p' "$here/../image/Containerfile" | sed 's/:[^:@]*@/@/')}
name=v3studio-project/packages-test
work=$(mktemp -d)
made=()

cleanup() {
  local image
  for image in "${made[@]}"; do "$packages" remove "$image" || true; done
  rm -rf "${work:?}"
}
trap cleanup EXIT
fail() {
  echo "FAIL: $*" >&2
  tail -n 40 "$work/said" >&2 || true
  exit 1
}
trap 'fail "line $LINENO"' ERR
test_() { echo "- $*"; }
build() { "$packages" build "$standard" "$name" >"$work/image" 2>"$work/said"; }
# The build refuses the list on stdin, says $1 and leaves nothing.
refuses() {
  ! build || fail "it built it"
  grep -qF -- "packages.sh: $1" "$work/said" || fail "it didn't say '$1'"
  leaves_nothing
}
leaves_nothing() {
  ! "$packages" images | grep "^localhost/$name@" || fail "it left an image"
  ! podman ps --all --external --format '{{.Names}}' | grep v3studio-building || fail "it left a container"
  ! podman image exists localhost/v3studio-building || fail "it left a name on the standard image"
}

test_ "a name that isn't a package's never reaches podman or apt"
# shellcheck disable=SC2016 # It has to stay as it is written.
for bad in -y 'jq xvfb' 'jq;id' '$(id)' ../jq jq=1 jq:i386 Jq ''; do
  printf '%s\n' jq "$bad" | refuses "the list holds something that isn't a package's name"
done
refuses "the list must hold 1 to 100 packages" </dev/null
seq -f 'p%g' 101 | refuses "the list must hold 1 to 100 packages"

test_ "a package that Ubuntu doesn't have is named, and one apt would take for an order"
printf '%s\n' jq no-such-package-x gcc- |
  refuses "Ubuntu has no package called gcc-; Ubuntu has no package called no-such-package-x"

test_ "packages that shut each other out are named"
printf '%s\n' postfix exim4-daemon-light | refuses "the list: these can't all be installed together"

test_ "a full disk stops it before it starts"
mkdir "$work/bin"
printf '#!/bin/sh\nprintf "Avail\\n2\\n"\n' >"$work/bin/df"
chmod +x "$work/bin/df"
PATH=$work/bin:$PATH refuses "the disk has too little room: this build needs 6 GiB free, and 2 GiB are free" <<<jq

test_ "one that is cut off leaves no image, and the next one builds"
setsid "$packages" build "$standard" "$name" <<<jq >"$work/image" 2>"$work/said" &
cut=$!
timeout 300 bash -c "until podman ps --all --external --format '{{.Names}}' | grep -q v3studio-building; do sleep 0.2; done" ||
  fail "it never began"
kill -KILL -- "-$cut"
wait "$cut" 2>/dev/null || true
! "$packages" images | grep "^localhost/$name@" || fail "a half-built image has a name"
"$packages" clean
leaves_nothing
build <<<jq || fail "it doesn't build after that"
first=$(<"$work/image")
made+=("$first")
[[ $first =~ ^localhost/$name@sha256:[0-9a-f]{64}$ ]] || fail "it isn't named by its digest"
"$packages" installed "$first" | grep -qx jq || fail "it has no jq"
podman image exists "$standard" || fail "the standard image lost its name"

test_ "the same list isn't built again, and another one is"
build <<<jq
grep -q "built already" "$work/said" || fail "it was built again"
[[ $(<"$work/image") == "$first" ]] || fail "it gave another image"
printf '%s\n' jq tree | build
made+=("$(<"$work/image")")
[[ ${made[1]} != "$first" ]] || fail "another list gave the same image"

test_ "images that are built here are listed, and only those can be removed"
[[ $("$packages" images | cut -d ' ' -f 1 | grep -c "^localhost/$name@") == 2 ]] || fail "it doesn't list both"
! "$packages" remove "$standard" 2>/dev/null || fail "it removed the standard image"
"$packages" remove "$first"
made=("${made[1]}")
! podman image exists "$first" || fail "it is still there"
"$packages" installed "${made[0]}" | grep -qx tree || fail "it removed the other one too"

test_ "an app in C with GTK builds in its workspace and passes its tests, with no network"
printf '%s\n' build-essential pkg-config python3 gettext appstream libgtk-4-dev libadwaita-1-dev \
  dbus-daemon desktop-file-utils xvfb xauth librsvg2-common fonts-dejavu-core fonts-noto-cjk \
  fonts-noto-color-emoji libxtst6 libgl1-mesa-dri | build || fail "the workspace"
gtk=$(<"$work/image")
made+=("$gtk")
# As loop-box starts a box, but for its relay. Each of the five runs has to pass: a sanitizer whose address is
# taken fails only now and then, and a project's tests would meet that here.
for _ in 1 2 3 4 5; do
  tar -C "$here/gtk-app" -cf - . | podman run --rm --interactive --init --pull=never --network=none \
    --userns=keep-id --user "$(id -u):$(id -g)" --cap-drop=all --security-opt=no-new-privileges --read-only \
    --tmpfs=/home/box:rw,nosuid,nodev,mode=1777 --env=HOME=/home/box --workdir=/home/box \
    --memory=4096m --memory-swap=4096m --pids-limit=1024 --timeout=600 --entrypoint=/bin/bash "$gtk" -c \
    'set -e; ! timeout 5 bash -c ": </dev/tcp/1.1.1.1/443" 2>/dev/null; mkdir app; tar -xf - -C app; make -C app test' \
    >"$work/said" 2>&1 || fail "the app's tests"
done
tail -n 3 "$work/said"

echo "packages.sh: passed"
