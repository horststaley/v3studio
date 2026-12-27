#!/usr/bin/env bash
# Tries home.sh for real. It makes the boxes' user and mounts disk images on this machine, so only
# CI's throwaway one runs it.
set -euo pipefail
if [[ ${LOOP_BOX_CI:-} != 1 || $EUID -ne 0 || -e /var/lib/loop-homes ]]; then
  echo "home.sh (test): only for CI, as root, on a machine with no /var/lib/loop-homes" >&2
  exit 2
fi
make=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/home.sh
homes=/var/lib/loop-homes
home=$homes/owner/some.repo-1/home
fail() {
  echo "FAIL: $*" >&2
  exit 1
}
as_agent() { runuser -u loop-agent -- "$@"; }
unit_of() { systemd-escape --path --suffix=mount "$1"; }

id -u loop-agent >/dev/null 2>&1 ||
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin loop-agent

for bad in "" owner owner/.. ../x ./x owner/a/b 'owner/a b' /etc; do
  "$make" "$bad" 2>/dev/null && fail "it took $bad for a repo"
done
for bad in 0GiB 20 20G '1GiB x' -1GiB; do
  "$make" owner/x "$bad" 2>/dev/null && fail "it took $bad for a size"
done
"$make" "owner/$(printf 'a-%.0s' {1..50})" 1GiB 2>/dev/null && fail "it took a name systemd can't"
[[ ! -e $homes ]] || fail "a refusal made something"

"$make" owner/some.repo-1 1GiB
mountpoint -q "$home" || fail "the home isn't on a filesystem of its own"
[[ $(stat -c '%U %a' "$home") == "loop-agent 700" ]] || fail "the home isn't the boxes' user's"
(($(stat -c %b "$homes/owner/some.repo-1/disk.img") * 512 >= 1 << 30)) || fail "its room isn't taken"
as_agent sh -c "echo kept >$home/note"

# Full at its own size, with none of the machine's disk taken.
free() { df --output=avail -k "$homes" | tail -1; }
before=$(free)
as_agent dd if=/dev/zero of="$home/big" bs=16M conv=fsync 2>/dev/null && fail "the home never filled"
size=$(stat -c %s "$home/big")
((size > 800 << 20 && size < 1 << 30)) || fail "the home filled at $size bytes"
((before - $(free) < 100 * 1024)) || fail "the home took room from the machine's own filesystem"
as_agent rm "$home/big"

# Unmounted, the folder beneath is root's: the boxes' user can't write there, and the launcher,
# which wants its own user's folder, starts no box on it. Mounted again, the note is there.
systemctl stop "$(unit_of "$home")"
[[ $(stat -c %U "$home") == root ]] || fail "the folder beneath isn't root's"
as_agent touch "$home/x" 2>/dev/null && fail "the boxes' user wrote beneath the home"
systemctl is-enabled --quiet "$(unit_of "$home")" || fail "it isn't mounted when the machine starts"
"$make" owner/some.repo-1 2GiB
[[ $(as_agent cat "$home/note") == kept ]] || fail "run again, it lost the home"

# Another project's is another disk, and removing one leaves the other.
"$make" owner/other 1GiB
[[ ! -e $homes/owner/other/home/note ]] || fail "two projects share a home"
"$make" --remove owner/other
[[ ! -e $homes/owner/other ]] || fail "the removed home left something"
[[ $(as_agent cat "$home/note") == kept ]] || fail "removing one home took another"
"$make" --remove owner/some.repo-1
[[ ! -e /etc/systemd/system/$(unit_of "$home") ]] || fail "the removed home left its unit"
echo "home.sh: passed"
