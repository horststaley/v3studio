#!/bin/bash
# Pictures of a commit's iPhone app, or of the Mac app, on simulated devices on this Linux machine.
# How to set it up, run it and remove it: docs/operations/09_iphone-pictures.md
set -euo pipefail

REPO=horststaley/v3studio
NAME=iphone-pictures
IMAGE=localhost/$NAME
PHONES=$NAME-phones
MAC=$NAME-mac
# The demo files that a commit brings, by name.
demo=()

here=$(dirname "$(realpath "$0")")
root=$(git -C "$here" rev-parse --show-toplevel)
home=${IPHONE_PICTURES_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/$NAME}
proc=${IPHONE_PICTURES_PROC:-/proc}

usage() {
  cat <<USAGE
usage: pictures.sh setup phones|mac     download Apple's system and make the devices (once)
       pictures.sh check COMMIT [--builds-of BRANCH]
                                        pictures of that commit's iPhone app
       pictures.sh gate PR              walk a pull request's iPhone app and post its "iPhone check"
       pictures.sh skip COMMIT          ends with 0 if that commit can't change the apps, with 3 if it can
       pictures.sh run COMMIT --out FOLDER
                                        gate's walk for loop/checks, which posts how it ended
       pictures.sh mac COMMIT|vX.Y.Z    pictures of the Mac app of a release or a built commit
       pictures.sh remove               delete the devices, Apple's systems and the app builds
USAGE
}

say() { echo "== $*" >&2; }
die() { echo "$*" >&2; exit "${code:-1}"; }

# The lock stays this script's own: podman leaves a process behind that would hold it.
podman() { command podman "$@" 9>&-; }

stop_waiting() { [ -z "${waited:-}" ] || kill "$waited" 2> /dev/null || true; }

stop() {
  stop_waiting
  [ -z "${pending:-}" ] || post failure "$reason" || true
  podman rm --force --time 5 --ignore "$NAME" > /dev/null 2>&1 || true
  [ -z "${work:-}" ] || rm -rf "$work"
}

# Runs a command that waits: a signal ends it together with this script, and at once.
waiting() {
  "$@" &
  waited=$!
  wait "$waited"
  waited=
}

# One run at a time: a run needs most of what the container may use.
begin() { # [wait]
  local tool
  for tool in podman git gh jq flock tar unzip; do
    command -v "$tool" > /dev/null || die "This needs $tool, which isn't installed."
  done
  mkdir -p "$home"
  # Until the lock is this run's, the container is another's.
  trap stop_waiting EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  exec 9> "$home/lock"
  if ! flock --nonblock 9; then
    [ "${1:-}" = wait ] || code=5 die "Another run is going on this machine. Wait for it to end."
    say "waiting for another run to end"
    waiting flock 9
  fi
  trap stop EXIT
  # Left by a run that was killed.
  podman rm --force --time 5 --ignore "$NAME" > /dev/null
  rm -rf "$home"/work.*
  work=$(mktemp -d "$home/work.XXXXXX")
}

build_image() {
  say "preparing the container"
  podman build --quiet --tag "$IMAGE" \
    --build-arg "NODE_VERSION=$(jq -r .engines.node "$root/package.json")" \
    --build-arg "PNPM_VERSION=$(jq -r '.packageManager | ltrimstr("pnpm@")' "$root/package.json")" \
    "$here" > /dev/null
  # podman's own filter, and personality(ADDR_NO_RANDOMIZE): without it every simulated process
  # keeps its own copy of the translated code, and memory runs out.
  # The core limit stays at the 1 the container begins with, at which the kernel writes no dump. The
  # simulated launchd sets it to 0, at which systemd-coredump writes all of it: that is answered as done.
  jq '(.syscalls[] | select(.names | index("prlimit64")) | .names) -= ["prlimit64", "setrlimit"] | .syscalls += [
    {names: ["personality"], action: "SCMP_ACT_ALLOW", args: [{index: 0, value: 262144, op: "SCMP_CMP_EQ"}]},
    {names: ["prlimit64"], action: "SCMP_ACT_ALLOW", args: [{index: 1, value: 4, op: "SCMP_CMP_NE"}]},
    {names: ["prlimit64"], action: "SCMP_ACT_ALLOW", args: [{index: 1, value: 4, op: "SCMP_CMP_EQ"}, {index: 2, value: 0, op: "SCMP_CMP_EQ"}]},
    {names: ["prlimit64"], action: "SCMP_ACT_ERRNO", errnoRet: 0, args: [{index: 1, value: 4, op: "SCMP_CMP_EQ"}, {index: 2, value: 0, op: "SCMP_CMP_NE"}]},
    {names: ["setrlimit"], action: "SCMP_ACT_ALLOW", args: [{index: 0, value: 4, op: "SCMP_CMP_NE"}]},
    {names: ["setrlimit"], action: "SCMP_ACT_ERRNO", errnoRet: 0, args: [{index: 0, value: 4, op: "SCMP_CMP_EQ"}]}]' \
    /usr/share/containers/seccomp.json > "$work/seccomp.json"
}

# Runs a job in the container. enter.sh closes the networks around this machine, then gives up the
# five capabilities that took. In the background, so a signal stops it at once.
contain() { # VOLUME MINUTES [PODMAN-OPTION...] -- JOB...
  local volume=$1 minutes=$2 options=()
  shift 2
  while [ "$1" != -- ]; do options+=("$1"); shift; done
  shift
  podman run --rm --interactive --init --name "$NAME" --ulimit core=1:1 --timeout $((minutes * 60)) \
    --network slirp4netns:allow_host_loopback=false,enable_ipv6=false --dns 1.1.1.1 \
    --cap-drop all --cap-add NET_ADMIN,SETUID,SETGID,SETPCAP,CHOWN \
    --security-opt "seccomp=$work/seccomp.json" \
    --cpus 10 --cpu-shares 128 --memory 20g --memory-swap 20g --pids-limit 6000 --shm-size 2g \
    --volume "$volume:/sim" --volume "$here:/opt/pictures:ro" \
    --volume "$root/scripts/scenarios/shell.ts:/opt/shell.ts:ro" "${options[@]}" \
    --entrypoint /opt/pictures/enter.sh "$IMAGE" "$@" <&0 &
  wait $!
}

# Copies what a run made out of its volume, also after a failure: plain files only, and none in place
# of one that is there, such as the log.
# The list of what was walked comes last, so a folder that has it has all the rest.
collect() { # VOLUME FOLDER
  podman run --rm --network none --cap-drop all --read-only --user sim --volume "$1:/sim:ro" \
    --workdir /sim/out --entrypoint sh "$IMAGE" -c '{ find . -type f ! -path ./walked.json -print0; find . -type f -path ./walked.json -print0; } |
      tar --create --null --files-from -' |
    tar --extract --directory "$2" --skip-old-files --no-same-owner --no-same-permissions
}

commit_of() {
  local id
  [[ $1 =~ ^[0-9a-f]{7,40}$ ]] || die "Name a commit by its id (7 to 40 of its letters and digits), not $1."
  if ! id=$(git -C "$root" rev-parse --verify --quiet "$1^{commit}"); then
    # Fetching takes only a whole id.
    id=$(gh api "repos/$REPO/commits/$1" --jq .sha) || die "There is no commit $1 here or on GitHub."
    git -C "$root" fetch --quiet origin "$id"
  fi
  # Git takes a branch of that name before a commit.
  [[ $id == "$1"* ]] || die "$1 is also the name of a branch or tag. Name the commit by its whole id."
  echo "$id"
}

new_folder() {
  local folder
  folder=$home/pictures/$(date -u +%Y%m%d-%H%M%S)-$1
  mkdir -p "$folder"
  echo "$folder"
}

# Downloads the newest simulator build whose native parts have this fingerprint, from a run of this
# repository's own branches: a fork's pull request can name an artifact anything.
find_build() { # FINGERPRINT BRANCH...
  local found fingerprint=$1
  shift
  found=$(BRANCHES=$(printf '%s\n' "$@") gh api --paginate "repos/$REPO/actions/artifacts?name=simulator-$fingerprint&per_page=100" --jq '
    .artifacts[] | select(.expired | not) | select((.workflow_run.head_branch | IN(env.BRANCHES | split("\n")[]))
      and .workflow_run.head_repository_id == .workflow_run.repository_id)
    | "\(.id) \(.workflow_run.head_sha)"' | sort --numeric-sort | tail -n 1)
  if [ -z "$found" ]; then
    reason="No simulator build has this commit's native parts: see Fork CI's Simulator build"
    code=3 die "No simulator build of ${*: -1} has this commit's native parts, so its pictures would be wrong.
Either the commit changes native parts, or ${*: -1}'s build isn't done or is over 90 days old.
docs/operations/09_iphone-pictures.md says how to have one built."
  fi
  read -r build_id build_commit <<< "$found"
  build=$home/builds/$build_id.zip
  if [ ! -f "$build" ]; then
    say "downloading the simulator build of ${build_commit:0:10}"
    mkdir -p "$home/builds"
    gh api "repos/$REPO/actions/artifacts/$build_id/zip" > "$work/build.zip"
    mv "$work/build.zip" "$build"
  fi
}

check() {
  local commit main branch=main folder status=0 started=$SECONDS
  [ $# -eq 1 ] || { [ $# -eq 3 ] && [ "$2" = --builds-of ] && branch=$3; } || { usage >&2; exit 2; }
  commit=$(commit_of "$1")
  begin
  main=$(main_commit)
  prepare "$main" "$commit" "$branch"
  folder=$(new_folder "${commit:0:10}")
  walk check "$commit" "$folder" || status=$?
  collect "$PHONES" "$folder"
  finish "$folder" "$status" $((SECONDS - started))
}

# GitHub's main, fetched if it isn't here.
main_commit() {
  local id
  id=$(gh api "repos/$REPO/git/ref/heads/main" --jq .object.sha)
  commit_of "$id"
}

# Puts a commit into the phones' volume, and finds the simulator build with its native parts. The demo
# files that the commit has changed, added or removed since it left main are its own.
prepare() { # MAIN COMMIT BRANCH...
  local main=$1 commit=$2 file
  shift 2
  git -C "$root" diff -z --name-only --no-renames "$main...$commit" -- \
    ':(top)scripts/iphone-pictures/demo-*' > "$work/demo"
  while IFS= read -r -d '' file; do
    if [[ ! $file =~ ^scripts/iphone-pictures/(demo-[A-Za-z0-9.-]+)$ ]]; then
      reason="A demo file needs a plain name, such as demo-tickets.ts"
      die "$reason"
    fi
    demo+=("${BASH_REMATCH[1]}")
  done < "$work/demo"
  podman volume exists "$PHONES" || die "There are no phones yet. Run: pictures.sh setup phones"
  build_image
  say "reading commit $commit"
  git -C "$root" archive --output "$work/tree.tar" "$commit" -- . ':(exclude).repos'
  contain "$PHONES" 10 -- prepare "${demo[@]}" < "$work/tree.tar" > "$work/fingerprint"
  echo "$commit $(tail -n 1 "$work/fingerprint")" > "$home/fingerprint"
  find_build "$(tail -n 1 "$work/fingerprint")" "$@"
}

walk() { # check|again COMMIT FOLDER [PODMAN-OPTION...]
  local job=$1 commit=$2 folder=$3
  shift 3
  # Up to two of the three hours may go to waiting for a quieter machine.
  contain "$PHONES" 180 --volume "$build:/in/app.zip:ro" "$@" -- "$job" "$commit" "$build_commit" \
    < /dev/null >> "$folder/log.txt" 2>&1
}

# A commit status on the head that `gate` read with the pull request, and on no other.
post() { # STATE LINE
  gh api "repos/$REPO/statuses/$head" --silent -f state="$1" -f context="iPhone check" -f description="${2:0:140}"
}

# The memory that the container may use.
enough_memory() { [ "$(awk '/^MemAvailable:/ { print int($2 / 1048576) }' "$proc/meminfo")" -ge 20 ]; }

# Waits, two hours at most, until that much is free. For the machine's load
# x86Sim waits, by its own limit, each time a phone starts.
quiet() {
  local tries=0
  while ! enough_memory; do
    [ "$tries" -gt 0 ] || say "waiting for 20 GB of free memory"
    if [ "$tries" -ge 240 ]; then
      reason="The machine had too little free memory for two hours"
      code=4 die "$reason. Start it again later."
    fi
    tries=$((tries + 1))
    waiting sleep 30
  done
}

# Walks a pull request's head, with its own steps, and tries missed ones again once. Reads the caller's
# `main`, and sets its `folder`, `status` and `line`.
walk_pull() { # NUMBER HEAD BRANCH
  local number=$1 head=$2 branch=$3 file
  # Before the old walks go, as main's last one can be among them.
  keep_mains_walk || say "main's last walk could not be kept"
  find "$home/pictures" "$home/builds" -mindepth 1 -maxdepth 1 \( -name '*-gate-*' -o -name '*.zip' \) \
    -mtime +13 -exec rm -rf {} + 2> /dev/null || true
  mkdir "$work/steps"
  git -C "$root" diff -z --name-only --no-renames --diff-filter=d "$main...$head" -- \
    ':(top,glob)scripts/iphone-pictures/steps/**' > "$work/own"
  while IFS= read -r -d '' file; do
    if [[ ! $file =~ ^scripts/iphone-pictures/steps/([a-z0-9-]+\.json)$ ]]; then
      reason="A file of steps needs a plain name, such as steps/gen-1.json"
      die "$reason"
    fi
    git -C "$root" show "$head:$file" > "$work/steps/${BASH_REMATCH[1]}"
  done < "$work/own"

  quiet
  prepare "$main" "$head" main "$branch"
  folder=$(new_folder "gate-pr$number-${head:0:10}")
  walk check "$head" "$folder" --volume "$work/steps:/in/steps:ro" || status=$?
  if [ "$status" = 4 ]; then
    say "some steps were missed; trying those again alone"
    quiet
    status=0
    walk again "$head" "$folder" --volume "$work/steps:/in/steps:ro" || status=$?
  fi
  collect "$PHONES" "$folder"
  [ ! -f "$folder/status.txt" ] || line=$(head -n 1 "$folder/status.txt" | tr -cd '[:print:]')
}

gate() {
  local pull state branch own main folder status=0 started=$SECONDS line=''
  if [ $# -ne 1 ] || [[ ! $1 =~ ^[1-9][0-9]*$ ]]; then usage >&2; exit 2; fi
  pull=$(gh api "repos/$REPO/pulls/$1" \
    --jq '"\(.state) \(.head.sha) \(.head.repo.id == .base.repo.id) \(.head.ref)"')
  read -r state head own branch <<< "$pull"
  [ "$state" = open ] || die "Pull request $1 isn't open."
  # The machine is the owner's, and a run executes the pull request's code.
  [ "$own" = true ] || die "Pull request $1 is from a fork, and those never run here."
  commit_of "$head" > /dev/null
  # Against main, also for a pull request into another branch: main is what the status guards.
  main=$(main_commit)
  if ! can_change_apps "$main" "$head"; then
    post success "Nothing to run: no file here can change the apps"
    say "pull request $1 can't change the apps, and its status says so"
    return
  fi

  begin wait
  reason="The check stopped before its end"
  post pending "Walking the app on simulated iPhones, once the machine is quiet"
  pending=true
  walk_pull "$1" "$head" "$branch"
  if [ "$status" = 0 ] && [ -n "$line" ]; then
    post success "$line"
    pending=
  else
    [ "$status" != 0 ] || status=1
    reason=${line:-The walk did not come to its end}
  fi
  finish "$folder" "$status" $((SECONDS - started))
}

# Ends with 3 if the commit can change the apps: 1 is also how this script ends when something goes wrong.
skip() {
  local commit main
  [ $# -eq 1 ] || { usage >&2; exit 2; }
  commit=$(commit_of "$1")
  main=$(main_commit)
  ! can_change_apps "$main" "$commit" || exit 3
}

# For the check service. Ends with 0 when every step passed, with 1 when the walk came to its end and steps
# were missed, and "not now" with 3 while no build has the native parts, 4 without room, 5 during another run.
run() {
  local head out pull number branch main waits fingerprint folder status=0 started=$SECONDS line=''
  if [ $# -ne 3 ] || [[ ! $1 =~ ^[0-9a-f]{40}$ ]] || [ "$2" != --out ] || [ ! -d "$3" ]; then usage >&2; exit 2; fi
  head=$(commit_of "$1")
  out=$(realpath "$3")
  pull=$(gh api "repos/$REPO/commits/$head/pulls" --jq '.[] | select(.state == "open"
    and .head.repo.id == .base.repo.id) | "\(.head.sha) \(.number) \(.head.ref)"' | grep "^$head " | head -n 1) ||
    die "No open pull request from this repository's own branches has the head $head."
  read -r _ number branch <<< "$pull"
  begin
  enough_memory || code=4 die "The machine has less than 20 GB of free memory."
  # Tried again every few minutes until there is a build, which needs no preparing to look for.
  read -r waits fingerprint 2> /dev/null < "$home/fingerprint" || true
  [ "${waits:-}" != "$head" ] || find_build "$fingerprint" main "$branch"
  main=$(main_commit)
  walk_pull "$number" "$head" "$branch"
  [[ $line != "The machine was too busy"* ]] || code=4 die "$line"
  compare "$folder" || say "the pictures could not be compared with main's"
  cp -r "$folder/." "$out"
  [ "$status" != 0 ] || [ -n "$line" ] || status=1
  finish "$out" "$status" $((SECONDS - started))
}

# Says in differs.txt which pictures aren't as in main's last walk, and puts those beside main's in differs.
compare() { # FOLDER
  rm -rf "$1/differs" "$1/differs.txt"
  podman run --rm --network none --cap-drop all --read-only --user sim --memory 4g --tmpfs /out:mode=1777 \
    --volume "$here/compare.ts:/opt/compare.ts:ro" --volume "$1:/walk:ro" --volume "$home/main:/main:ro" \
    --entrypoint sh "$IMAGE" -c 'node /opt/compare.ts /walk /main /out && tar --create --directory /out .' |
    tar --extract --directory "$1" --no-same-owner --no-same-permissions
}

# Keeps main's last walk: the newest one by `gate` or `run` that passed and whose head has merged into main.
# GitHub says what merged, and the folder's name, which is this script's own, whose walk it is.
keep_mains_walk() {
  local walk name kept number commit merged
  mkdir -p "$home/main"
  kept=$(cat "$home/main/walk.txt" 2> /dev/null || true)
  while IFS= read -r walk; do
    name=${walk##*/}
    [[ $name > $kept ]] || return 0
    [[ $name =~ -gate-pr([0-9]+)-([0-9a-f]{10})$ ]] || continue
    number=${BASH_REMATCH[1]} commit=${BASH_REMATCH[2]}
    # One that broke off or missed steps lacks pictures, which would count as new in every later walk.
    jq --exit-status '.missed == []' "$walk/walked.json" > /dev/null 2>&1 || continue
    merged=$(gh api "repos/$REPO/pulls/$number" \
      --jq 'select(.merged_at != null and .base.ref == "main") | .head.sha') || continue
    [[ $merged == "$commit"* ]] || continue
    # The container reads them as another user. What is kept goes only once all of the new one is there.
    rm -rf "$home/main.new" && cp -r "$walk" "$home/main.new" && echo "$name" > "$home/main.new/walk.txt" &&
      chmod -R a+rX "$home/main.new" && rm -rf "$home/main" && mv "$home/main.new" "$home/main"
    return
  done < <(find "$home/pictures" -mindepth 1 -maxdepth 1 -name '*-gate-pr*' | sort --reverse)
}

# Whether HEAD has a change that MAIN doesn't, in a file that MAIN doesn't list as one that can't change
# the apps. If git can't tell, it counts as one.
can_change_apps() { # MAIN HEAD
  local line others=()
  while read -r line; do
    [[ -z $line || $line == \#* ]] || others+=(":(top,exclude,glob)$line")
  done < <(git -C "$root" show "$1:scripts/iphone-pictures/cannot-change-the-apps.txt")
  ! git -C "$root" diff --quiet --no-renames "$1...$2" -- ':(top)' "${others[@]}"
}

finish() { # FOLDER STATUS SECONDS
  [ ${#demo[@]} = 0 ] || echo "Demo files of the commit's own: ${demo[*]}" >> "$1/report.txt"
  say "$(find "$1" -name '*.png' ! -name 'FAILED-*' | wc -l) pictures in $(($3 / 60)) min $(($3 % 60)) s: $1"
  if [ "$2" != 0 ]; then
    tail -n 20 "$1/log.txt" >&2
    die "Not every picture was made. The whole log is $1/log.txt"
  fi
}

# The Mac app of a release, or of a commit whose release files Fork CI built.
find_mac_app() { # COMMIT-OR-TAG
  local tag=$1 run
  if [[ ! $tag =~ ^v[0-9] ]]; then
    commit=$(commit_of "$tag")
    tag=$(gh api "repos/$REPO/git/matching-refs/tags/v" --jq ".[] | select(.object.sha == \"$commit\") | .ref | ltrimstr(\"refs/tags/\")" | head -n 1)
  fi
  if [ -n "$tag" ]; then
    gh release download "$tag" --repo "$REPO" --pattern 'V3-Studio-*-arm64.zip' --dir "$work/mac"
  else
    for run in $(gh run list --repo "$REPO" --workflow fork-ci.yml --event workflow_dispatch \
      --commit "$commit" --status success --limit 100 --json databaseId --jq '.[].databaseId'); do
      ! gh run download "$run" --repo "$REPO" --name release-assets --dir "$work/mac" 2> /dev/null || break
    done
    [ -d "$work/mac" ] || code=3 die "Nothing has built the Mac app of $commit.
docs/operations/09_iphone-pictures.md says how to have it built."
  fi
  build=$(ls "$work"/mac/V3-Studio-*-arm64.zip)
}

# The graphics card's devices, and its driver's 64-bit libraries, which must match the kernel's.
graphics_card() {
  local node name path
  card=(--security-opt unmask=ALL --volume "$work/nv:/opt/nv:ro" --env LD_LIBRARY_PATH=/opt/nv
    --env VK_ICD_FILENAMES=/opt/nv/nvidia_icd.json --env __EGL_VENDOR_LIBRARY_FILENAMES=/opt/nv/10_nvidia.json)
  for node in /dev/nvidia0 /dev/nvidiactl /dev/nvidia-uvm /dev/nvidia-modeset; do
    [ -e "$node" ] || die "This needs an NVIDIA graphics card, and $node isn't here."
    card+=(--device "$node")
  done
  for node in /sys/class/drm/card? /sys/class/drm/renderD*; do
    [ "$(basename "$(readlink -f "$node/device/driver")")" != nvidia ] || card+=(--device "/dev/dri/$(basename "$node")")
  done
  mkdir "$work/nv"
  while read -r name path; do
    cp --dereference "$path" "$work/nv/$name"
  done < <(ldconfig -p | sed -nE 's/^\s*(\S*nvidia\S*) \(libc6,x86-64.*=> (.*)$/\1 \2/p' | sort -u -k 1,1)
  cp --dereference /usr/share/vulkan/icd.d/nvidia_icd.json /usr/share/glvnd/egl_vendor.d/10_nvidia.json "$work/nv/"
}

mac() {
  local folder commit='' status=0 started=$SECONDS
  [ $# -eq 1 ] || { usage >&2; exit 2; }
  begin
  podman volume exists "$MAC" || die "There is no Mac yet. Run: pictures.sh setup mac"
  [ "$(awk '/^MemAvailable:/ { print int($2 / 1048576) }' /proc/meminfo)" -ge 16 ] ||
    die "The Mac needs 16 GB of free memory. Try again when less is running."
  find_mac_app "$1"
  build_image
  graphics_card
  folder=$(new_folder "mac-${1:0:10}")
  contain "$MAC" 25 "${card[@]}" --volume "$build:/in/app.zip:ro" -- mac \
    < /dev/null > "$folder/log.txt" 2>&1 || status=$?
  collect "$MAC" "$folder"
  finish "$folder" "$status" $((SECONDS - started))
}

setup() {
  local volume what disk free answer
  card=()
  case ${1:-} in
    phones) volume=$PHONES what="iOS 27.2" disk=90 ;;
    mac) volume=$MAC what="macOS 27.3.1" disk=50 ;;
    *) usage >&2; exit 2 ;;
  esac
  begin
  if ! podman volume exists "$volume"; then
    free=$(df --output=avail --block-size=1G "$(podman info --format '{{.Store.GraphRoot}}')" | tail -n 1)
    [ "$free" -ge "$disk" ] || die "This needs $disk GB of free disk; podman's has $free GB."
    # Only the owner may take Apple's terms on, so this asks a person and has no way around it.
    echo "This downloads $what from Apple. Apple's terms allow its simulators and systems only on"
    echo "Apple's own computers, so using them here is the owner's decision to make."
    read -r -p "Are you the owner, and do you want to go on? Type yes: " answer 2> /dev/tty < /dev/tty ||
      die "The owner has to run this at a terminal."
    [ "$answer" = yes ] || die "Nothing was downloaded."
    podman volume create "$volume" > /dev/null
  fi
  build_image
  [ "$1" != mac ] || graphics_card
  contain "$volume" 180 "${card[@]}" -- "setup-$1" < /dev/null
  say "ready"
}

remove() {
  begin
  local volume
  for volume in "$PHONES" "$MAC"; do
    ! podman volume exists "$volume" || podman volume rm --force "$volume" > /dev/null
  done
  podman image rm --force --ignore "$IMAGE" > /dev/null
  rm -rf "$home/builds" "$home/main" "$home/fingerprint"
  say "removed. The pictures stay in $home/pictures until you delete them."
}

command=${1:-}
[ $# -eq 0 ] || shift
case $command in
  setup | check | gate | skip | run | mac | remove) "$command" "$@" ;;
  *) usage >&2; exit 2 ;;
esac
