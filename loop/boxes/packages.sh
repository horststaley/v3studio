#!/usr/bin/env bash
# Adds Ubuntu packages to a standard box image, for one project (README.md, "A project's own
# packages"). It runs as the boxes' user, never as root: v3studio-project runs it for each build.
#
#   ./packages.sh build STANDARD NAME <list   # STANDARD with the listed packages, as localhost/NAME,
#                                             # tried in a box without network; prints its digest name
#   ./packages.sh installed IMAGE             # the packages an image has, a line each
#   ./packages.sh images                      # each image built here: its digest name and its size
#   ./packages.sh remove IMAGE...             # removes images built here
#   ./packages.sh clean                       # removes what a build that was cut off left
#
# The list is package names from Ubuntu's archive, a line each, and nothing else. One that is built
# already, from the same image, list and archive, is not built again.
set -euo pipefail
export LC_ALL=C

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
files=$here/image/packages
# Every name of a build under way, so what one leaves is told from all else.
BUILDING=v3studio-building
PREFIX=v3studio-project
MOST=100
ROOM_GIB=6
MINUTES=60
# The setup's workflow builds again when it reads this (loop/workflows/lib/projectPrograms.ts).
NO_ARCHIVE="Ubuntu's archive couldn't be read"
# shellcheck disable=SC2016 # dpkg-query fills these in.
INSTALLED='${db:Status-Status} ${Package}\n'

say() { printf '%s\n' "$*" >&2; }
die() {
  say "packages.sh: $*"
  exit 1
}
usage() {
  sed -n 's/^#   \(\.\/packages\.sh.*\)/\1/p' "$here/packages.sh" >&2
  exit 2
}
pinned() { [[ $1 =~ ^[a-z0-9][a-z0-9./_-]*@sha256:[0-9a-f]{64}$ ]] || die "$1 isn't an image named by its digest"; }

# The names on stdin, sorted, into `names`.
read_names() {
  local name
  mapfile -t names < <(sort -u)
  ((${#names[@]} >= 1 && ${#names[@]} <= MOST)) || die "the list must hold 1 to $MOST packages"
  for name in "${names[@]}"; do
    [[ $name =~ ^[a-z0-9][a-z0-9+.-]{1,99}$ ]] || die "the list holds something that isn't a package's name"
  done
}

clean() {
  local left
  left=$(podman ps --all --external --format '{{.Names}}' | grep "^$BUILDING" || true)
  # shellcheck disable=SC2086 # Names of podman's own, without spaces.
  [[ -z $left ]] || podman rm --force --time 0 $left >/dev/null
  for left in "localhost/$BUILDING" "localhost/$BUILDING-new"; do
    # With one name alone, podman takes every name off the image, the standard one's own too.
    ! podman image exists "$left" || podman untag "$left" "$left:latest"
  done
  podman image prune --force --filter "label=$PREFIX" >/dev/null
  rm -rf "${HOME:?}/.$BUILDING"
}

digest_name() { printf '%s@%s\n' "${1%:*}" "$(podman image inspect --format '{{.Digest}}' "$1")"; }

room() { echo $(($(df --output=avail -B1G "$(podman info --format '{{.Store.GraphRoot}}')" | tail -n 1))); }

# Why the build with this log failed, in a line or two for the owner.
why() {
  if grep -qiE 'no space left on device|disk quota exceeded|enough free space' "$1" || (($(room) < 1)); then
    echo "the disk is full"
  elif grep -q '^FAILED ' "$1"; then
    sed -n 's/^FAILED [^:]*: \(Ubuntu has no package .*\)/\1/p; /: Ubuntu has no package /d; s/^FAILED //p' "$1" |
      awk '!seen[$0]++' | head -n 5 | paste -sd ';' | sed 's/;/; /g'
  elif grep -q '^E: Failed to fetch ' "$1"; then
    echo "$NO_ARCHIVE"
  else
    grep -v '^ *$' "$1" | tail -n 3 | paste -sd ' '
  fi
}

# Whether apt's last try of a download in this log failed.
unanswered() { grep -E '^(Get|Hit|Ign|Err):' "$1" | tail -n 1 | grep -qE '^(Ign|Err):'; }

# Starts the image as a box is started, without a network, and checks that each package is there.
try() {
  local has missing
  has=$(podman run --rm --name "$BUILDING-try" --pull=never --network=none --userns=keep-id \
    --user "$(id -u):$(id -g)" --cap-drop=all --security-opt=no-new-privileges --read-only \
    --timeout=600 --entrypoint=/usr/bin/dpkg-query "$1" -W -f "$INSTALLED") || die "the new workspace doesn't start"
  missing=$(comm -23 <(printf '%s\n' "${names[@]}") <(sed -n 's/^installed //p' <<<"$has" | sort -u))
  [[ -z $missing ]] || die "the workspace doesn't have $(paste -sd ' ' <<<"$missing") after all"
}

build() {
  local standard=$1 name=$2 key image work free ended
  pinned "$standard"
  [[ $name =~ ^$PREFIX/[a-z0-9]+(-[a-z0-9]+)*$ ]] || die "$name isn't a name for such an image"
  read_names
  # shellcheck source=image/browser/pins source-path=SCRIPTDIR
  . "$here/image/browser/pins"
  key=$({
    printf '%s\n' "$standard" "$UBUNTU_SNAPSHOT" "${names[@]}"
    cat "$files/Containerfile" "$files/add-packages"
  } | sha256sum | cut -c 1-32)
  image=localhost/$name:$key
  if podman image exists "$image"; then
    say "It is built already"
    digest_name "$image"
    return
  fi
  clean
  trap 'clean || true' EXIT
  podman image exists "$standard" || podman pull --quiet "$standard" >/dev/null || die "the standard image can't be had"
  free=$(room)
  ((free >= ROOM_GIB)) || die "the disk is full: a build needs $ROOM_GIB GiB, and $free are left"

  work=$HOME/.$BUILDING
  mkdir -m 0700 "$work"
  cp "$files/Containerfile" "$files/add-packages" "$work/"
  printf '%s\n' "${names[@]}" >"$work/packages"
  # Under this name, so what a build that is killed leaves carries it.
  podman tag "$standard" "localhost/$BUILDING"
  timeout --kill-after=60 "${MINUTES}m" podman build --pull=never --layers=false --force-rm \
    --build-arg BASE="localhost/$BUILDING" --build-arg UBUNTU_SNAPSHOT="$UBUNTU_SNAPSHOT" \
    --label "$PREFIX=$name" --tag "localhost/$BUILDING-new" "$work" </dev/null 2>&1 |
    tee "$work/log" | sed -u 's/^/  | /' >&2 || {
    ended=${PIPESTATUS[0]}
    # 137 is a build that had to be killed, at the limit or by the machine before it.
    if ((ended == 124 || (ended == 137 && SECONDS >= MINUTES * 60))); then
      ! unanswered "$work/log" || die "it took longer than $MINUTES minutes: $NO_ARCHIVE"
      die "it took longer than $MINUTES minutes"
    fi
    die "$(why "$work/log")"
  }
  try "localhost/$BUILDING-new"
  # Only now has it the name it is known by.
  podman tag "localhost/$BUILDING-new" "$image"
  digest_name "$image"
}

installed() {
  pinned "$1"
  podman run --rm --pull=missing --quiet --network=none --cap-drop=all --read-only --timeout=120 \
    --entrypoint=/usr/bin/dpkg-query "$1" -W -f "$INSTALLED" |
    sed -n 's/^installed //p' | sort -u
}

images() {
  local all
  all=$(podman images --filter "label=$PREFIX" --format '{{.Repository}}@{{.Digest}} {{.Size}}') ||
    die "podman can't list its images"
  grep "^localhost/$PREFIX/" <<<"$all" | sort -u || true
}

remove() {
  local image failed=0
  (($#)) || usage
  for image in "$@"; do
    [[ $image =~ ^localhost/$PREFIX/[a-z0-9-]+@sha256:[0-9a-f]{64}$ ]] || die "$image isn't one built here"
  done
  for image in "$@"; do podman image rm "$image" >/dev/null || failed=1; done
  return "$failed"
}

command -v podman >/dev/null || die "podman isn't installed"
((EUID != 0)) || die "run it as the boxes' user, not as root"
case ${1:-}:$# in
  build:3) build "$2" "$3" ;;
  installed:2) installed "$2" ;;
  images:1) images ;;
  remove:*) remove "${@:2}" ;;
  clean:1) clean ;;
  *) usage ;;
esac
