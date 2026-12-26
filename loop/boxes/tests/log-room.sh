#!/usr/bin/env bash
# Tries proxy/log-room.sh for real, with the proxy's own unit around a program that fills the log.
# It makes the proxy's user and folders on this machine, so only CI's throwaway one runs it.
set -euo pipefail
if [[ ${LOOP_BOX_CI:-} != 1 || $EUID -ne 0 || -e /var/lib/loop-proxy ]]; then
  echo "log-room.sh (test): only for CI, as root, on a machine with no loop-proxy" >&2
  exit 2
fi
proxy=$(cd "$(dirname "${BASH_SOURCE[0]}")/../proxy" && pwd)
state=/var/lib/loop-proxy
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

groupadd --system loop-warden
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin loop-proxy
install -d -m 0700 -o loop-proxy -g loop-proxy "$state" "$state/log" /run/loop-proxy
echo '{"before":true}' >"$state/log/hosts.log"
# As a setup cut short after it moved a log leaves one.
install -d -m 0700 -o loop-proxy -g loop-proxy "$state/log.before"
echo '{"earlier":true}' >"$state/log.before/hosts.log"

# A proxy still starting may write to the log's folder: nothing moves until it's stopped.
printf '[Service]\nType=oneshot\nExecStart=/bin/sleep 300\n' >/etc/systemd/system/loop-proxy.service
systemctl daemon-reload
systemctl start --no-block loop-proxy
timeout 30 bash -c 'until systemctl show --property ActiveState loop-proxy | grep -q =activating; do sleep 0.1; done'
"$proxy/log-room.sh" && fail "it moved the log of a proxy that was starting"
grep -q before "$state/log/hosts.log" || fail "it moved the log before it refused"
systemctl stop loop-proxy

# The proxy's unit as it is, but for what it runs, which fills the log and stops. Each block is on
# the disk before the next: written any faster, they pass the unit's MemoryMax and it is killed.
sed -e 's/^Type=.*/Type=oneshot/' -e 's/^Restart=.*/Restart=no/' \
  -e "s|^ExecStart=.*|ExecStart=/bin/dd if=/dev/zero of=$state/log/hosts.log bs=16M oflag=append,dsync conv=notrunc|" \
  "$proxy/loop-proxy.service" >/etc/systemd/system/loop-proxy.service
systemctl daemon-reload
systemctl start loop-proxy && fail "the proxy started with its log on no filesystem of its own"
[[ $(stat -c %s "$state/log/hosts.log") -lt 100 ]] || fail "it wrote before its log had room"
systemctl reset-failed loop-proxy || true

"$proxy/log-room.sh"
mountpoint -q "$state/log" || fail "the log isn't on a filesystem of its own"
taken=$(($(stat -c %b "$state-log.img") * 512))
((taken >= 4 << 30)) || fail "only $taken bytes of the log's room are taken"
[[ $(stat -c '%U %a' "$state/log") == "loop-proxy 700" ]] || fail "the log's folder isn't the proxy's"
grep -q before "$state/log.before/hosts.log" || fail "the log from before is gone"
grep -q earlier "$state/log.before.~1~/hosts.log" || fail "the log kept earlier is gone"

free() { df --output=avail -k /var/lib | tail -1; }
before=$(free)
systemctl start loop-proxy && fail "the log never filled"
said=$(journalctl --unit loop-proxy --no-pager | tail -20)
[[ $said == *"No space left on device"* ]] || fail "it stopped for another reason: $said"
(($(df --output=avail -k "$state/log" | tail -1) < 10 * 1024)) || fail "the log has room left"
size=$(stat -c %s "$state/log/hosts.log")
((size > 3 << 30 && size < 4 << 30)) || fail "the log filled at $size bytes"
# Journal lines and the like may take a little; the log took none.
((before - $(free) < 100 * 1024)) || fail "the log took room from the machine's own filesystem"

# Run again it changes nothing, and after a restart of the machine the unit mounts the log itself.
"$proxy/log-room.sh"
[[ $(stat -c %s "$state/log/hosts.log") == "$size" ]] || fail "run again, it changed the log"
systemctl stop "$(systemd-escape --path --suffix=mount "$state/log")"
systemctl reset-failed loop-proxy || true
systemctl start loop-proxy && fail "the log never filled, mounted again"
mountpoint -q "$state/log" || fail "the proxy's unit didn't mount its log"
echo "log-room.sh: passed"
