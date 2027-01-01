#!/usr/bin/env bash
# Adds Ubuntu packages to a standard box image, for one project, or builds the project's own image
# file on it (README.md, "A project's own packages" and "A project's own image file"). It runs as the
# boxes' user, never as root: v3studio-project runs it for each build.
#
#   ./packages.sh build STANDARD NAME <list   # STANDARD with the listed packages, as localhost/NAME,
#                                             # tried in a box without network; prints its digest name
#   ./packages.sh file STANDARD NAME COMMIT SHA256 PATH <pack
#                                             # the same with the image file at PATH of a commit, whose
#                                             # objects are the pack and whose text has that digest
#   ./packages.sh installed IMAGE             # the packages an image has, a line each
#   ./packages.sh starts IMAGE                # whether an image starts as a box does
#   ./packages.sh images                      # each image built here: its digest name and its size
#   ./packages.sh remove IMAGE...             # removes images built here
#   ./packages.sh clean                       # removes what a build that was cut off left
#
# The list is package names from Ubuntu's archive, a line each, and nothing else. One that is built
# already, from the same image and the same list and archive or file and commit, is not built again.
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
# An image file may build compilers from source (README.md has what that was measured to take).
FILE_ROOM_GIB=25
FILE_MINUTES=120
# What of the standard image an image file may not change: the relay with git's credential helper, Claude
# Code's managed settings and instructions, and git's and npm's settings.
KEPT=(usr/local/libexec/loop-box etc/claude-code etc/gitconfig usr/local/etc/npmrc)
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

# What a build leaves, but for the layers of an image file: the next role's image may start with them.
tidy() {
  local left
  left=$(podman ps --all --external --format '{{.Names}}' | grep "^$BUILDING" || true)
  # shellcheck disable=SC2086 # Names of podman's own, without spaces.
  [[ -z $left ]] || podman rm --force --time 0 $left >/dev/null
  for left in "localhost/$BUILDING" "localhost/$BUILDING-new"; do
    # With one name alone, podman takes every name off the image, the standard one's own too.
    ! podman image exists "$left" || podman untag "$left" "$left:latest"
  done
  podman image prune --force --filter "label=$PREFIX" >/dev/null
  # A file's own cache can hold files of other users of the build's.
  rm -rf "${HOME:?}/.$BUILDING" 2>/dev/null || podman unshare rm -rf "${HOME:?}/.$BUILDING"
}
clean() {
  tidy
  podman image prune --force --filter "label=$BUILDING" >/dev/null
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

named() { [[ $1 =~ ^$PREFIX/[a-z0-9]+(-[a-z0-9]+)*$ ]] || die "$1 isn't a name for such an image"; }

# Prints the image's digest name if it is built already.
built() {
  podman image exists "$1" || return 1
  say "It is built already"
  digest_name "$1"
}

# Makes `work`, an empty folder, once the standard image is there and $2 GiB are free.
begin() {
  local free
  tidy
  trap 'tidy || true' EXIT
  podman image exists "$1" || podman pull --quiet "$1" >/dev/null || die "the standard image can't be had"
  free=$(room)
  ((free >= $2)) || die "the disk has too little room: this build needs $2 GiB free, and $free GiB are free"
  work=$HOME/.$BUILDING
  mkdir -m 0700 "$work" "$work/tmp"
  # Under this name, so what a build that is killed leaves carries it.
  podman tag "$1" "localhost/$BUILDING"
}

# Runs podman's build of `localhost/$BUILDING-new` with these words after its own, for $1 minutes at most.
# It fails with why in `reason`.
run_build() {
  local minutes=$1 ended
  shift
  # What a build downloads or puts in a cache mount goes with the folder, so no other build finds it there.
  # The layers of images that stay are podman's to take again (README.md).
  TMPDIR=$work/tmp timeout --kill-after=60 "${minutes}m" podman build --force-rm \
    --build-arg BASE="localhost/$BUILDING" --build-arg UBUNTU_SNAPSHOT="$UBUNTU_SNAPSHOT" \
    --tag "localhost/$BUILDING-new" "$@" </dev/null 2>&1 |
    tee "$work/log" | sed -u 's/^/  | /' >&2 || {
    ended=${PIPESTATUS[0]}
    # 137 is a build that had to be killed, at the limit or by the machine before it.
    if ((ended == 124 || (ended == 137 && SECONDS >= minutes * 60))); then
      reason="it took longer than $minutes minutes"
      ! unanswered "$work/log" || reason+=": $NO_ARCHIVE"
    else
      reason=$(why "$work/log")
    fi
    return 1
  }
}

# Only now has it the name it is known by.
finish() {
  podman tag "localhost/$BUILDING-new" "$1"
  digest_name "$1"
}

build() {
  local standard=$1 name=$2 key work reason names
  pinned "$standard"
  named "$name"
  read_names
  key=$({
    printf '%s\n' "$standard" "$UBUNTU_SNAPSHOT" "${names[@]}"
    cat "$files/Containerfile" "$files/add-packages"
  } | sha256sum | cut -c 1-32)
  ! built "localhost/$name:$key" || return 0
  begin "$standard" "$ROOM_GIB"
  cp "$files/Containerfile" "$files/add-packages" "$work/"
  printf '%s\n' "${names[@]}" >"$work/packages"
  run_build "$MINUTES" --pull=never --layers=false --label "$PREFIX=$name" "$work" || die "$reason"
  try "localhost/$BUILDING-new"
  finish "localhost/$name:$key"
}

# The files of the commit in the pack on stdin, in $work/source. Git names each object by what is in it, so
# these are the commit's whoever made the pack.
unpack() {
  local commit=$1 sum=$2 path=$3 entry
  local -x GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_DIR=$work/git
  git init --quiet --bare "$work/git"
  # Without the commit it is a whole pack of nothing, so this is one that was cut off.
  git index-pack --stdin >/dev/null 2>&1 ||
    die "the files of the commit $commit didn't come whole from the project's folder: the server's disk may be full"
  # Its parents aren't in the pack.
  echo "$commit" >"$work/git/shallow"
  entry=$(git ls-tree "$commit" -- "$path" 2>/dev/null) ||
    die "the project's folder on the server doesn't have the commit $commit"
  [[ $entry == 100[67][45][45]\ blob\ * ]] || die "the image file $path isn't a file in the commit $commit"
  [[ $(git cat-file blob "$commit:$path" | sha256sum) == "$sum  -" ]] ||
    die "the image file $path has another text in the commit $commit than you said Yes to"
  mkdir "$work/source"
  git --work-tree="$work/source" checkout --quiet "$commit" -- . >&2 || die "the commit $commit can't be unpacked"
  # `.gitattributes` can have git write another text than the commit has. This is the one you said Yes to.
  git cat-file blob "$commit:$path" >"$work/source/$path"
  # The layers of one role's image count for the next one's only while their files are as old.
  find "$work/source" -exec touch --no-dereference --date="@$(git show --no-patch --format=%ct "$commit")" {} +
}

# A digest of each part in KEPT as an image has it, with its owners and modes. The standard image's own
# tools look at it, never the image's.
parts_of() {
  # shellcheck disable=SC2016 # The container's shell expands these.
  podman run --rm --name "$BUILDING-look" --pull=never --network=none --cap-drop=all --read-only --timeout=600 \
    --mount=type=image,source="$1",destination=/looked-at --env=LC_ALL=C --user=0:0 --entrypoint=/bin/bash \
    "localhost/$BUILDING" -c 'cd /looked-at || exit 1
      for part in "$@"; do
        sum=$({
          # A link on the way there would lead out of the image.
          up=$part
          while up=$(dirname "$up"); [[ $up != . ]]; do stat -c %F "$up"; done
          find "$part" -printf "%y %m %U:%G %p %l\n" | sort
          find "$part" -type f -exec sha256sum {} + | sort
        } 2>&1 | sha256sum)
        echo "/$part ${sum%% *}"
      done' look "${KEPT[@]}"
}
variables_of() { podman image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" | sort; }

# Whether the new image is the standard one with something added, and has its parts as they were.
compare() {
  local old=localhost/$BUILDING new=localhost/$BUILDING-new format changed names part
  format='{{range .RootFS.Layers}}{{println .}}{{end}}'
  [[ $(podman image inspect --format "$format" "$new") == "$(podman image inspect --format "$format" "$old")"* ]] ||
    die "the image file doesn't end on the workspace's image: its last stage has to start with FROM \${BASE}, after a line ARG BASE"
  { parts_of "$old" >"$work/parts" && parts_of "$new" >"$work/parts.new" && variables_of "$old" >"$work/variables" &&
    variables_of "$new" >"$work/variables.new"; } || die "the new workspace can't be looked at"
  changed=$(comm -13 <(sort "$work/parts") <(sort "$work/parts.new") | cut -d ' ' -f 1)
  # A volume would lie over what the image has in that place.
  for part in Entrypoint Volumes; do
    format="{{json .Config.$part}}"
    [[ $(podman image inspect --format "$format" "$new") == "$(podman image inspect --format "$format" "$old")" ]] ||
      changed+=$'\n'"the ${part,,}"
  done
  # Each variable of the standard image but PATH, and any new one that git, npm or Claude Code would read as
  # a setting. git finds its settings by XDG_CONFIG_HOME too, and npm by PREFIX.
  names=$(sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$work/variables" | grep -vx PATH | paste -sd '|' || true)
  changed+=$'\n'$(comm -3 "$work/variables" "$work/variables.new" | tr -d '\t' | cut -d = -f 1 |
    grep -xiE "${names:-PATH}|(git|npm_config|claude|anthropic)_.*|xdg_config_home|prefix" | grep -vx PATH | sort -u | sed 's/^/the variable /' || true)
  changed=$(grep . <<<"$changed" | paste -sd ',' | sed 's/,/, /g') || true
  [[ -z $changed ]] || die "the image file changes what has to stay as the workspace has it: $changed"
}

build_file() {
  local standard=$1 name=$2 commit=$3 sum=$4 path=$5 key work reason
  pinned "$standard"
  named "$name"
  [[ $commit =~ ^[0-9a-f]{40}$ && $sum =~ ^[0-9a-f]{64}$ ]] || die "that names no commit and no file"
  [[ $path =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ && ! /$path/ =~ /(\.\.?|-[^/]*)/ ]] || die "that is no path of a file"
  key=$(printf '%s\n' "$standard" "$UBUNTU_SNAPSHOT" "$commit" "$sum" "$path" | sha256sum | cut -c 1-32)
  ! built "localhost/$name:$key" || return 0
  begin "$standard" "$FILE_ROOM_GIB"
  unpack "$commit" "$sum" "$path"
  # With its layers kept until `clean`: a stage that doesn't start from the workspace is built once for all roles.
  run_build "$FILE_MINUTES" --pull=missing --layers --layer-label "$BUILDING=$name" --label "$PREFIX=$name" \
    --file "$work/source/$path" "$work/source" || {
    [[ $reason == "$NO_ARCHIVE" || $reason == "the disk is full" ]] || reason="the image file couldn't be built: $reason"
    die "$reason"
  }
  compare
  starts "localhost/$BUILDING-new" || die "the image file makes a workspace that doesn't start"
  finish "localhost/$name:$key"
}

# Whether an image starts as a box does: by its own entrypoint, without a network. It need have nothing else.
starts() {
  podman run --rm --replace --name "$BUILDING-try" --pull=missing --quiet --network=none --userns=keep-id \
    --user "$(id -u):$(id -g)" --cap-drop=all --security-opt=no-new-privileges --read-only --timeout=600 \
    "$1" /bin/true >&2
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
# shellcheck source=image/browser/pins source-path=SCRIPTDIR
. "$here/image/browser/pins"
case ${1:-}:$# in
  build:3) build "$2" "$3" ;;
  file:6) build_file "${@:2}" ;;
  installed:2) installed "$2" ;;
  starts:2) pinned "$2" && starts "$2" ;;
  images:1) images ;;
  remove:*) remove "${@:2}" ;;
  clean:1) clean ;;
  *) usage ;;
esac
