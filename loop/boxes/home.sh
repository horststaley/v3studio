#!/usr/bin/env bash
# Makes, or removes, the home folder a project's dispatcher keeps between its boxes: a disk image
# of a fixed size, mounted for the boxes' user. Run by the owner as root, once setup.sh has run.
# See README.md, "The dispatcher's home".
#
#   sudo ./home.sh REPO [SIZE]     REPO as in the config, owner/name; SIZE such as 40GiB (20GiB)
#   sudo ./home.sh --remove REPO   deletes the home and everything in it
#
# Safe to run again: a home that is already there keeps its size and what is in it.
set -euo pipefail

AGENT=loop-agent
HOMES=/var/lib/loop-homes

usage() {
  sed -n 's/^#   sudo/sudo/p' "$0" >&2
  exit 2
}

remove=0
if [[ ${1:-} == --remove ]]; then
  remove=1
  shift
fi
repo=${1:-}
size=${2:-20GiB}
[[ $# -ge 1 && $# -le $((2 - remove)) ]] || usage
# As the launcher's config takes one.
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ && ! $repo =~ (^|/)\.\.?(/|$) ]] || usage
[[ $size =~ ^[1-9][0-9]{0,4}GiB$ ]] || usage
if [[ $EUID -ne 0 ]]; then
  echo "home.sh: run it with sudo" >&2
  exit 1
fi

place=$HOMES/$repo
home=$place/home
image=$place/disk.img
unit=$(systemd-escape --path --suffix=mount "$home")
# systemd writes each hyphen as four characters, and a file's name holds 255.
if ((${#unit} > 255)); then
  echo "home.sh: $repo has too many hyphens for the name of a systemd mount" >&2
  exit 1
fi

if ((remove)); then
  if mountpoint -q "$home"; then umount "$home"; fi
  systemctl disable "$unit" 2>/dev/null || true
  rm -f "/etc/systemd/system/$unit" "$image" "$image.new"
  systemctl daemon-reload
  # Only empty folders: nothing here is deleted by walking it.
  rmdir "$home" "$place"
  echo "home.sh: removed $repo's home"
  exit 0
fi

# Root's until the image is mounted on it, so the launcher, which wants its own user's, starts no
# box on the folder beneath.
install -d -m 0755 -o root -g root "$HOMES" "${place%/*}" "$place"
mountpoint -q "$home" || install -d -m 0755 -o root -g root "$home"
if [[ -e $image ]]; then
  echo "home.sh: $repo has a home already, which keeps its size" >&2
else
  # All its room is taken now, so a home can't run the machine's disk short later, nor the disk
  # it. Moved into place once whole, so one cut short is made again.
  trap 'rm -f "$image.new"' EXIT
  (umask 077 && fallocate --length "$size" "$image.new")
  # Without nodiscard, mkfs gives the unused room back to the disk.
  mkfs.ext4 -q -m 0 -E nodiscard "$image.new"
  sync "$image.new"
  mv "$image.new" "$image"
fi
cat >"/etc/systemd/system/$unit" <<UNIT
# Made by loop/boxes/home.sh.
[Unit]
Description=The home of $repo's dispatcher

[Mount]
What=$image
Where=$home
Type=ext4
Options=loop,nosuid,nodev

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$unit"
systemctl start "$unit"
# The folder is now the new filesystem's own.
install -d -m 0700 -o "$AGENT" -g "$AGENT" "$home"
echo "home.sh: $repo's home is $home"
