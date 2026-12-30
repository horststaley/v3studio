#!/usr/bin/env bash
# Builds an image and a project's workspace while Ubuntu's archive is out, with rootless podman, as the
# boxes' user:
#
#   ./archive.sh [STANDARD]
#
# STANDARD is as for packages.sh here. archive.py stands in for the archive: it is out for a while, or for
# good, and else passes on what the real one says. The images are the real ones, made from a STANDARD
# whose apt is told to reach the archive through it. It removes the images it made. Not while
# v3studio-project builds one.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
boxes=$here/..
standard=${1:-$(sed -n 's/^ARG BASE=//p' "$boxes/image/Containerfile" | sed 's/:[^:@]*@/@/')}
name=v3studio-project/archive-test
# As long as tests/image.rs gives an image.
IMAGE_LIMIT=12m
work=$(mktemp -d)
made=() archives=() building=''

cleanup() {
  local archive image
  if [[ -n $building ]]; then
    kill "$building" 2>/dev/null || true
    wait "$building" || true
  fi
  for archive in "${archives[@]}"; do kill "$archive" 2>/dev/null || true; done
  for image in $("$boxes/packages.sh" images | cut -d ' ' -f 1 | grep "^localhost/$name@"); do
    "$boxes/packages.sh" remove "$image" || true
  done
  for image in "${made[@]}"; do podman image rm --force "$image" >/dev/null 2>&1 || true; done
  rm -rf "${work:?}"
}
trap cleanup EXIT
fail() {
  echo "FAIL: $*" >&2
  tail -n 40 "$work"/*.said "$work"/*.asked >&2 || true
  exit 1
}
trap 'fail "line $LINENO"' ERR
test_() { echo "- $*"; }

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=snapshot.ubuntu.com \
  -addext subjectAltName=DNS:snapshot.ubuntu.com -keyout "$work/key" -out "$work/certificate" 2>/dev/null

# Starts an archive named $1, which is out as $2 says for $3 seconds, and makes a standard image that
# asks it, localhost/archive-test:$1.
archive() {
  local context=$work/$1
  python3 -I "$here/archive.py" "$work/certificate" "$work/key" "$2" "$3" "$work/$1.port" >"$work/$1.asked" 2>&1 &
  archives+=("$!")
  timeout 20 bash -c "until [[ -s $work/$1.port ]]; do sleep 0.1; done" || fail "the archive $1 doesn't start"
  mkdir "$context"
  cp "$work/certificate" "$context/"
  printf 'Acquire::https::Proxy "http://%s:%s";\nAcquire::https::CaInfo "/etc/ssl/archive-test.pem";\n' \
    "$(hostname -I | cut -d ' ' -f 1)" "$(<"$work/$1.port")" >"$context/apt.conf"
  printf '%s\n' "FROM $standard" 'COPY --chmod=0644 certificate /etc/ssl/archive-test.pem' \
    'COPY --chmod=0644 apt.conf /etc/apt/apt.conf.d/99-archive-test' >"$context/Containerfile"
  made+=("localhost/archive-test:$1")
  podman build --quiet --tag "localhost/archive-test:$1" "$context" >/dev/null
}
# The dispatcher's image and a workspace with jq, on the standard image $1. The image is built in the
# background, so `exec` makes its process the one that cleanup ends.
image() {
  exec timeout "$IMAGE_LIMIT" podman build --pull=never --layers=false --force-rm --build-arg BUILDER="localhost/archive-test:$1" \
    -f "$boxes/image/dispatcher/Containerfile" -t localhost/archive-test:image "$boxes" >"$work/image.said" 2>&1
}
workspace() {
  local digest
  digest=$(podman image inspect --format '{{.Digest}}' "localhost/archive-test:$1")
  "$boxes/packages.sh" build "localhost/archive-test@$digest" "$name" <<<jq >"$work/workspace.image" 2>"$work/workspace.said"
}

test_ "an image and a workspace are built through an outage, with nobody doing anything"
made+=(localhost/archive-test:image)
archive dropping drop 60
archive refusing 503 60
image dropping &
building=$!
workspace refusing || fail "the workspace"
wait "$building" || fail "the image"
building=''
for asked in "dropping.asked:drop" "refusing.asked:503"; do
  for file in InRelease '[.]deb'; do
    grep -q "^${asked#*:} .*$file\$" "$work/${asked%:*}" || fail "${asked%.*} wasn't out for $file"
  done
done
podman run --rm --network=none --entrypoint=/usr/bin/python3 localhost/archive-test:image --version >/dev/null ||
  fail "the image has no Python"
"$boxes/packages.sh" installed "$(<"$work/workspace.image")" | grep -qx jq || fail "the workspace has no jq"

test_ "without an archive both wait about five minutes, end and say why"
archive gone 503 inf
SECONDS=0
image gone &
building=$!
! workspace gone || fail "it built a workspace"
((SECONDS >= 240 && SECONDS <= 600)) || fail "the workspace took $SECONDS seconds"
grep -qxF "packages.sh: Ubuntu's archive couldn't be read" "$work/workspace.said" || fail "the workspace doesn't say why"
! wait "$building" || fail "it built an image"
building=''
((SECONDS >= 240 && SECONDS <= 600)) || fail "the image took $SECONDS seconds"
grep -q '^E: Failed to fetch https://snapshot.ubuntu.com/.* 503  Service Unavailable' "$work/image.said" ||
  fail "the image doesn't say why"

test_ "a workspace cut off at its time limit meanwhile says why too"
mkdir "$work/bin"
# shellcheck disable=SC2016 # For the stand-in's own shell.
printf '#!/bin/sh\nshift 2\nexec /usr/bin/timeout --kill-after=60 40 "$@"\n' >"$work/bin/timeout"
chmod +x "$work/bin/timeout"
! (PATH=$work/bin:$PATH && workspace gone) || fail "it built a workspace"
grep -qxF "packages.sh: it took longer than 60 minutes: Ubuntu's archive couldn't be read" "$work/workspace.said" ||
  fail "it doesn't say why"

echo "archive.sh: passed"
