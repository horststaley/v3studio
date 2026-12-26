#!/usr/bin/env bash
# Gives the egress proxy's log a filesystem of its own, of a fixed size. setup.sh runs it, as
# root, once the proxy's user is there. See ../README.md, "The log's room".
# Safe to run again: a log already on its own filesystem is left as it is.
set -euo pipefail

PROXY=loop-proxy
ROOM=4GiB
LOG=/var/lib/loop-proxy/log
IMAGE=/var/lib/loop-proxy-log.img

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
unit=$(systemd-escape --path --suffix=mount "$LOG")

if ! mountpoint -q "$LOG"; then
  # Also not one that is starting, or waiting to start again.
  if [[ ! $(systemctl show --property ActiveState --value loop-proxy) =~ ^(inactive|failed)$ ]]; then
    echo "log-room.sh: the proxy's log moves to a filesystem of its own: once no box runs," \
      "systemctl stop loop-proxy, then run this again" >&2
    exit 1
  fi
  if [[ ! -e $IMAGE ]]; then
    # All its room is taken now, so neither the log nor anything else can run the other short.
    # Moved into place once whole, so one cut short is made again.
    rm -f "$IMAGE.new"
    (umask 077 && fallocate --length "$ROOM" "$IMAGE.new")
    # Without nodiscard, mkfs gives the unused room back to the disk.
    mkfs.ext4 -q -m 0 -E nodiscard "$IMAGE.new"
    sync "$IMAGE.new"
    mv "$IMAGE.new" "$IMAGE"
  fi
  if [[ -e $LOG/hosts.log ]]; then
    # One kept there already gets a number.
    mv --backup=numbered --no-target-directory "$LOG" "$LOG.before"
    echo "log-room.sh: the log so far is in $LOG.before" >&2
  fi
fi
install -d -m 0700 -o "$PROXY" -g "$PROXY" /var/lib/loop-proxy "$LOG"
install -m 0644 -o root -g root "$here/loop-proxy-log.mount" "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl start "$unit"
# The folder is now the new filesystem's own.
install -d -m 0700 -o "$PROXY" -g "$PROXY" "$LOG"
