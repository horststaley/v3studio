#!/usr/bin/env bash
# One-time machine setup for loop-box, the egress proxy and the warden, run by the owner as root.
# See README.md.
#
#   sudo ./setup.sh [--dry-run] OWNER
#
# OWNER is the user V3 Studio runs as. Build the binaries as OWNER first (README.md, "Setup").
# Safe to run again: each step checks what is already there. --dry-run prints the commands
# instead, and needs no root.
set -euo pipefail

AGENT=loop-agent
WARDEN=loop-warden
PROXY=loop-proxy
CALLERS=loop-callers
DISK_QUOTA_GIB=20
# Files as well as bytes. (The launcher bounds its own walk of the objects by the names in them.)
FILE_QUOTA=2000000
LIBEXEC=/usr/local/libexec/loop-box
SUDOERS=/etc/sudoers.d/loop-box

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
warden_dir=$(cd "$here/../warden" && pwd)

dry=0
if [[ ${1:-} == --dry-run ]]; then
  dry=1
  shift
fi
if [[ $# -ne 1 ]]; then
  echo "usage: sudo $0 [--dry-run] OWNER" >&2
  exit 2
fi
owner=$1

run() {
  if ((dry)); then
    printf '+'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

have_user() { ((!dry)) && id -u "$1" >/dev/null 2>&1; }
have_group() { ((!dry)) && getent group "$1" >/dev/null; }

if ((!dry)) && [[ $EUID -ne 0 ]]; then
  echo "setup.sh: run it with sudo (or --dry-run to see the commands)" >&2
  exit 1
fi
if ((!dry)) && ! id -u "$owner" >/dev/null 2>&1; then
  echo "setup.sh: no user $owner" >&2
  exit 1
fi
box_bin="$here/target/release/loop-box"
proxy_bin="$here/proxy/target/release/loop-proxy"
warden_bin="$warden_dir/target/release/loop-warden"
for bin in "$box_bin" "$proxy_bin" "$warden_bin"; do
  if ((!dry)) && [[ ! -x $bin ]]; then
    echo "setup.sh: build $bin first (README.md, \"Setup\")" >&2
    exit 1
  fi
done

# Users and the group. loop-agent is an ordinary user (rootless podman needs its subuid range
# and a home for its containers' storage) with no shell and no password.
have_group "$CALLERS" || run groupadd --system "$CALLERS"
if ! have_user "$AGENT"; then
  run useradd --create-home --home-dir "/var/lib/$AGENT" --shell /usr/sbin/nologin "$AGENT"
fi
run passwd --lock "$AGENT"
# Its home, as its account names it: an account made before may have another than this one.
agent_home=$(getent passwd "$AGENT" | cut -d: -f6 || true)
[[ -n $agent_home ]] || agent_home=/var/lib/$AGENT
# It must be its own: a shared folder named as its home would be closed to everyone else. Its
# path must have no link in it, and every folder above it must be root's alone, so no one else
# can swap it, or any folder on its way, for another before the chmod below.
root_only() { [[ $(stat -c %u "$1") == 0 ]] && (((8#$(stat -c %a "$1") & 8#022) == 0)); }
if ((!dry)); then
  if [[ $(realpath -e "$agent_home" 2>/dev/null) != "$agent_home" || $agent_home == / ]] ||
    [[ ! -d $agent_home || $(stat -c %U "$agent_home") != "$AGENT" ]]; then
    echo "setup.sh: $AGENT's home, $agent_home, isn't a folder of its own with no link in its path" >&2
    exit 1
  fi
  folder=$agent_home
  while [[ $folder != / ]]; do
    folder=$(dirname "$folder")
    root_only "$folder" || {
      echo "setup.sh: $folder, above $AGENT's home, isn't root's alone" >&2
      exit 1
    }
  done
fi
# Its containers' storage, every box's checkout among it, is its own: no one else reads it.
run chmod 0700 "$agent_home"
if ((!dry)) && ! grep -q "^$AGENT:" /etc/subuid; then
  echo "setup.sh: $AGENT has no range in /etc/subuid, which rootless podman needs" >&2
  exit 1
fi
have_user "$WARDEN" ||
  run useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$WARDEN"
# The egress proxy holds the model's and registries' credentials, so it is a user of its own,
# in the warden's group to claim each box's ticket, and in no group of the agents'.
have_user "$PROXY" ||
  run useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$PROXY"
run usermod --append --groups "$WARDEN" "$PROXY"
# The owner's V3 Studio starts the launcher, which asks the warden and runs the one sudo command.
# Boxes serve one caller: loop-callers holds only the owner, whose uid the config names.
run usermod --append --groups "$CALLERS,$WARDEN" "$owner"
if ((!dry)); then
  others=$(getent group "$CALLERS" | cut -d: -f4 | tr ',' '\n' | grep -vx "$owner" | paste -sd, - || true)
  if [[ -n $others ]]; then
    echo "setup.sh: $CALLERS must hold only $owner; remove the others: $others" >&2
    exit 1
  fi
fi
# The launcher opens only the projects' objects in it to loop-agent, to read; nothing else of the
# owner's home is open to others.
run chmod 0750 "$(getent passwd "$owner" | cut -d: -f6 || echo "/home/$owner")"

# Rootless podman for loop-agent: its own systemd user instance, so its runtime folder exists
# when no one is logged in as it. A box's one way out is its own socket of the egress proxy's.
# Rootless podman sets a box's memory and process limits through cgroups systemd delegates.
if ((dry)) || [[ ! -e /etc/systemd/system/user@.service.d/loop-box.conf ]]; then
  run install -d -m 0755 /etc/systemd/system/user@.service.d
  if ((dry)); then
    echo "+ write /etc/systemd/system/user@.service.d/loop-box.conf: [Service] Delegate=memory pids"
  else
    printf '[Service]\nDelegate=memory pids\n' >/etc/systemd/system/user@.service.d/loop-box.conf
  fi
  run systemctl daemon-reload
fi
run loginctl enable-linger "$AGENT"
if ((dry)); then agent_uid=UID; else agent_uid=$(id -u "$AGENT"); fi
if ((!dry)); then
  for _ in $(seq 50); do
    [[ -d /run/user/$agent_uid ]] && break
    sleep 0.2
  done
  [[ -d /run/user/$agent_uid ]] || {
    echo "setup.sh: /run/user/$agent_uid didn't appear after enable-linger" >&2
    exit 1
  }
fi
# A user manager already running when the delegation was added keeps what it started with.
controllers=/sys/fs/cgroup/user.slice/user-$agent_uid.slice/user@$agent_uid.service/cgroup.controllers
delegated() { grep -qw memory "$controllers" 2>/dev/null && grep -qw pids "$controllers" 2>/dev/null; }
if ((dry)); then
  echo "+ check $controllers names memory and pids; if not: systemctl restart user@$agent_uid.service"
elif ! delegated; then
  echo "setup.sh: restarting $AGENT's systemd user manager to delegate memory and pids;" \
    "boxes it runs now stop" >&2
  systemctl restart "user@$agent_uid.service"
  for _ in $(seq 50); do
    delegated && break
    sleep 0.2
  done
  delegated || {
    echo "setup.sh: $AGENT's user manager still has no memory and pids controllers ($controllers)," \
      "so boxes would run without their memory and process limits" >&2
    exit 1
  }
fi

# The mount loop-agent's home is on, whose filesystem gets the quota below.
if ((dry)); then
  agent_fs=$(df --output=target "$agent_home" 2>/dev/null | tail -1 || true)
  [[ -n $agent_fs ]] || agent_fs=/var/lib
else
  agent_fs=$(df --output=target "$agent_home" | tail -1) || {
    echo "setup.sh: can't find the filesystem of $AGENT's home, $agent_home" >&2
    exit 1
  }
fi

# Where loop-agent's podman keeps its containers and their volumes, every box's checkout among
# them, must be under its 0700 home and on the home's own mount: no one else reads them there,
# and the quota covers them. Another filesystem, or a bind mount of a folder from elsewhere,
# is refused. A storage config can move them, so podman itself is asked.
if ((dry)); then
  echo "+ ask podman as $AGENT where it keeps its containers and volumes; refuse any not under $agent_home on $agent_fs"
else
  stores=$(cd / && runuser -u "$AGENT" -- env -i PATH=/usr/local/bin:/usr/bin:/bin \
    HOME="$agent_home" XDG_RUNTIME_DIR="/run/user/$agent_uid" \
    podman info --format '{{.Store.GraphRoot}}{{"\n"}}{{.Store.VolumePath}}') || {
    echo "setup.sh: can't ask podman, as $AGENT, where it keeps its containers" >&2
    exit 1
  }
  while IFS= read -r store; do
    [[ $(realpath -m "$store") == "$agent_home"/* ]] || {
      echo "setup.sh: $AGENT's podman keeps its storage at '$store', outside its home," \
        "$agent_home; keep it there (README.md, \"Disk\")" >&2
      exit 1
    }
    # Podman makes the volumes folder when it first needs it: its nearest folder counts.
    folder=$store
    while [[ ! -e $folder ]]; do folder=$(dirname "$folder"); done
    [[ $(df --output=target "$folder" | tail -1) == "$agent_fs" ]] || {
      echo "setup.sh: $AGENT's podman keeps its storage at '$store', on another mount than" \
        "its home's, $agent_fs (README.md, \"Disk\")" >&2
      exit 1
    }
  done <<<"$stores"
fi

# The disk and file quota, on the filesystem of loop-agent's home.
if ((dry)) || quotaon -pu "$agent_fs" 2>/dev/null | grep -q ' is on'; then
  run setquota -u "$AGENT" 0 $((DISK_QUOTA_GIB * 1024 * 1024)) 0 "$FILE_QUOTA" "$agent_fs"
else
  echo "setup.sh: user quotas are off on $agent_fs, so loop-agent's disk isn't limited;" \
    "README.md, \"Disk\", says how to turn them on" >&2
fi

# The launcher, its config and the sudoers line.
run install -d -m 0755 -o root -g root "$LIBEXEC"
run install -m 0755 -o root -g root "$box_bin" "$LIBEXEC/loop-box"
if ((dry)); then owner_uid=OWNER_UID; else owner_uid=$(id -u "$owner"); fi
if ((dry)) || [[ ! -e $LIBEXEC/config.json ]]; then
  run install -m 0644 -o root -g root "$here/config.example.json" "$LIBEXEC/config.json"
  run sed -i "s/\"owner_uid\": [0-9]*/\"owner_uid\": $owner_uid/" "$LIBEXEC/config.json"
elif ! grep -Eq "\"owner_uid\": *$owner_uid([^0-9]|\$)" "$LIBEXEC/config.json"; then
  echo "setup.sh: $LIBEXEC/config.json must name $owner's uid: \"owner_uid\": $owner_uid" >&2
fi
for provider in claude codex; do
  run ln -sfn "$LIBEXEC/loop-box" "/usr/local/bin/loop-box-$provider"
done
run ln -sfn "$LIBEXEC/loop-box" /usr/local/bin/loop-box
run visudo --check --file "$here/loop-box.sudoers"
run install -m 0440 -o root -g root "$here/loop-box.sudoers" "$SUDOERS"
run visudo --check

# The warden, as its README's "Running it" says. It starts once its config is in place.
run install -m 0755 -o root -g root "$warden_bin" /usr/local/bin/loop-warden
run install -m 0644 -o root -g root "$warden_dir/loop-warden.service" \
  /etc/systemd/system/loop-warden.service
run install -d -m 0700 -o "$WARDEN" -g "$WARDEN" /var/lib/loop-warden /var/lib/loop-warden/policies
run systemctl daemon-reload
run systemctl enable loop-warden

# The egress proxy. Its run folder is the proxy's, with the agents' group and the set-group-id
# bit: each box's socket made there is the agents' group's to connect to, and the group may
# reach a socket by name but not list them.
if ((dry)); then
  echo "+ write /etc/tmpfiles.d/loop-proxy.conf: d /run/loop-proxy 2710 $PROXY $AGENT -"
else
  printf 'd /run/loop-proxy 2710 %s %s -\n' "$PROXY" "$AGENT" >/etc/tmpfiles.d/loop-proxy.conf
fi
run systemd-tmpfiles --create /etc/tmpfiles.d/loop-proxy.conf
run install -m 0755 -o root -g root "$proxy_bin" /usr/local/bin/loop-proxy
run install -m 0644 -o root -g root "$here/proxy/loop-proxy.service" \
  /etc/systemd/system/loop-proxy.service
run systemctl daemon-reload
# Its log's own filesystem, after the unit, which doesn't start without it: a setup cut short here
# leaves no older unit to log elsewhere.
run "$here/proxy/log-room.sh"
run install -d -m 0700 -o "$PROXY" -g "$PROXY" /var/lib/loop-proxy /var/lib/loop-proxy/credentials
if ((dry)) || [[ ! -e /var/lib/loop-proxy/config.json ]]; then
  run install -m 0600 -o "$PROXY" -g "$PROXY" "$here/proxy/config.example.json" \
    /var/lib/loop-proxy/config.json
  run sed -i "s/\"callers\": \[[0-9]*\]/\"callers\": [$agent_uid]/" /var/lib/loop-proxy/config.json
fi
run systemctl daemon-reload
run systemctl enable loop-proxy
if ((dry)); then proxy_uid=PROXY_UID; else proxy_uid=$(id -u "$PROXY"); fi

cat >&2 <<EOF
setup.sh: done. Still to do by hand (README.md, "Setup"):
  - edit $LIBEXEC/config.json: the owner's paths, each project's main checkout, repo and its
    pinned image for each role;
  - put the warden's policies, config, App key and V3 Studio token in /var/lib/loop-warden, with
    the owner's uid in its config's "callers" and $PROXY's, $proxy_uid, in its "proxies", then:
    systemctl start loop-warden;
  - edit /var/lib/loop-proxy/config.json: each project's allowlist and routes; put each route's
    credential in /var/lib/loop-proxy/credentials, owned by $PROXY, mode 0600; then:
    systemctl start loop-proxy;
  - log $owner out and in again, so the new groups apply.
EOF
