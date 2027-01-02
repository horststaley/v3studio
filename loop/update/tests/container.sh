#!/usr/bin/env bash
# Runs update.sh in a container with systemd of its own, by rootful podman: sudo ./container.sh NODE
# NODE is a Linux node to put in it. With PROGRAMS, a folder of the loop's three programs, it runs
# project.sh and then root.sh instead: sudo ./container.sh NODE PROGRAMS
set -euo pipefail
node=$(realpath -e "${1:?usage: sudo $0 NODE [PROGRAMS]}")
tests=(update.sh)
loop=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
base=$(sed -n 's/^ARG BASE=//p' "$loop/boxes/image/Containerfile")
name=v3studio-update-test
# Kept through sudo, the caller's would get files of root's, and its own podman would fail on them.
unset XDG_RUNTIME_DIR
context=$(mktemp -d)
cleanup() {
  podman rm --force --ignore --time 0 "$name" >/dev/null
  rm -rf "${context:?}"
}
trap cleanup EXIT
mkdir -p "$context/loop/boxes/image/browser" "$context/loop/warden/tests"
cp "$loop/boxes/home.sh" "$loop/boxes/packages.sh" "$loop/boxes/setup.sh" "$context/loop/boxes/"
cp -R "$loop/boxes/image/packages" "$context/loop/boxes/image/"
cp "$loop/boxes/image/browser/pins" "$context/loop/boxes/image/browser/"
if [[ -n ${2:-} ]]; then
  tests=(project.sh root.sh)
  mkdir -p "$context/loop/workflows/lib"
  cp "$loop"/workflows/lib/{root,project}Card.ts "$context/loop/workflows/lib/"
  cp "$loop/warden/tests/project-cards.json" "$context/loop/warden/tests/"
  cp -R "$2" "$context/loop/bin"
fi
cp "$node" "$context/node"
cp -R "$loop/update" "$context/loop/update"
podman build --quiet --build-arg BASE="$base" --tag "$name" --file "$loop/update/tests/Containerfile" "$context"
podman run --detach --name "$name" --privileged --systemd=always "$name" >/dev/null
podman exec "$name" timeout 60 bash -c \
  'until systemctl is-system-running 2>/dev/null | grep -qE "running|degraded"; do sleep 0.5; done'
for test in "${tests[@]}"; do
  podman exec --env UPDATE_TEST=1 "$name" "/src/loop/update/tests/$test"
done
