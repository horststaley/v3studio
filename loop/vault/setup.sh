#!/usr/bin/env bash
# Installs loop-vault, the store of logins, and makes its encrypted file. The owner runs it as root,
# in a terminal of their own: it shows the recovery key there, once. See README.md.
#
#   sudo ./setup.sh [--dry-run] [--restore FILE] OWNER
#
# OWNER is the user V3 Studio runs as. Build the program as OWNER first (README.md, "Setup").
# Safe to run again: it installs the program anew and keeps the store that is there. --restore puts
# a downloaded file in the store's place, with its recovery key. --dry-run prints the commands
# instead, and needs no root.
set -euo pipefail

VAULT=loop-vault
WARDEN=loop-warden
BIN=/usr/local/bin/loop-vault
KEYS=/etc/loop-vault
KEY=$KEYS/server-key.cred
# The key of a store that was made here, until its recovery key has been shown.
UNSEEN=$KEYS/server-key.unseen.cred
STORE=/var/lib/loop-vault/logins.age
LOCK=/run/loop-vault-setup.lock

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
built=$here/target/release/loop-vault

die() {
  echo "setup.sh: $*" >&2
  exit 1
}
usage() {
  echo "usage: sudo $0 [--dry-run] [--restore FILE] OWNER" >&2
  exit 2
}

dry=0
backup=
while [[ ${1:-} == --* ]]; do
  case $1 in
    --dry-run) dry=1 ;;
    --restore)
      backup=${2:-}
      [[ -n $backup ]] || usage
      shift
      ;;
    *) usage ;;
  esac
  shift
done
[[ $# -eq 1 ]] || usage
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

# Runs the program once, as the store's user, with the sealed key in $1 and no network.
vault() {
  local key=$1
  shift
  run systemd-run --quiet --wait --collect --pipe --unit=loop-vault-setup --uid="$VAULT" --gid="$VAULT" \
    -p LoadCredentialEncrypted="server-key:$key" -p StateDirectory=loop-vault -p StateDirectoryMode=0700 \
    -p UMask=0077 -p LimitCORE=0 -p MemorySwapMax=0 -p NoNewPrivileges=yes -p ProtectSystem=strict \
    -p ProtectHome=yes -p PrivateTmp=yes -p PrivateDevices=yes -p PrivateNetwork=yes \
    "$BIN" "$@"
}

# Seals a new key for this machine. Its TPM, if it has one, isn't bound to the firmware's state: an
# update of the firmware would lock the store.
new_key() {
  if ((dry)); then
    echo "+ $BIN key | systemd-creds encrypt --name=server-key --tpm2-pcrs= - $1"
  else
    "$BIN" key | systemd-creds encrypt --name=server-key --tpm2-pcrs= - "$1"
  fi
  run chmod 0600 "$1"
}

# Before a file goes back, sets aside what would be wrong beside it: the sign that the store was never
# started, and a key that doesn't open here. That and the key in $1 are on the disk before the store is,
# so that neither a kill nor a power cut leaves the wrong one there.
set_aside() {
  run rm -f "$UNSEEN.old" "$KEY.old"
  [[ ! -e $UNSEEN ]] || run mv -f "$UNSEEN" "$UNSEEN.old"
  [[ $1 == "$KEY" || ! -e $KEY ]] || run mv -f "$KEY" "$KEY.old"
  run sync "$1" "$KEYS"
}
# The file was refused, so the store is as it was. That is on the disk too, so that a power cut doesn't
# bring the names from before back. A disk that fails here doesn't keep the service from its start.
put_back() {
  [[ ! -e $UNSEEN.old ]] || mv -f "$UNSEEN.old" "$UNSEEN"
  [[ ! -e $KEY.old ]] || mv -f "$KEY.old" "$KEY"
  sync "$KEYS" || true
}

if ((!dry)); then
  [[ $EUID -eq 0 ]] || die "run it with sudo (or --dry-run to see the commands)"
  id -u "$owner" >/dev/null 2>&1 || die "no user $owner"
  id -u "$WARDEN" >/dev/null 2>&1 || die "set up the warden first (loop/warden/README.md)"
  command -v systemd-creds >/dev/null || die "this needs systemd 250 or newer, for systemd-creds"
  [[ -x $built ]] || die "build $built first (README.md, \"Setup\")"
  [[ -z $backup || -f $backup ]] || die "no file $backup"
  # Two runs at once would seal two keys, and a store opens with one of them. Only root may read the
  # file, as whoever reads it can hold its lock.
  (umask 077 && : >>"$LOCK")
  exec 9<"$LOCK"
  flock --nonblock 9 ||
    die "another run of this setup is still going. This one changed nothing. Wait until that one ends, then run this again."
fi

make=0
if [[ -n $backup ]]; then
  :
elif ((dry)) || [[ ! -e $STORE ]]; then
  make=1
elif [[ ! -e $KEY && -e $UNSEEN ]]; then
  die "stopped. This run changed nothing.

An earlier run made the store, but was cut short. It may never have shown the recovery key, and
nothing can show that key again. The store was never started, so no login is in it. Make a new one:

  1. Move the old store away:
     sudo mv $STORE $STORE.unseen
  2. Run this setup again. Write down the recovery key it shows: no earlier one opens the new store.
"
elif [[ ! -e $KEY ]]; then
  die "stopped. This run changed nothing.

The store is there, $STORE,
but not this machine's key to it, $KEY.

If you have the recovery key, open the store with it. If it's refused, check the key and try again:
     sudo $0 --restore $STORE $owner

Only if you don't have the key, make a new store. No one can read the old one's logins without it:
  1. Move the old store away. Keep it, in case you find the key:
     sudo mv $STORE $STORE.unopened
  2. Run this setup again, and write down the recovery key it shows.
"
fi
# The recovery key goes to and from the terminal alone, never through a pipe or a log.
if ((!dry && make)) || [[ $dry == 0 && -n $backup ]]; then
  { exec 3<>/dev/tty; } 2>/dev/null || die "run it in a terminal: the recovery key is shown or typed there"
fi

if ((dry)) || ! id -u "$VAULT" >/dev/null 2>&1; then
  run useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$VAULT"
fi
# It asks the warden whether the owner made a change; V3 Studio's server asks it.
run usermod --append --groups "$WARDEN" "$VAULT"
restart=
[[ $dry == 0 && " $(id -nG "$owner") " == *" $VAULT "* ]] || restart=1
run usermod --append --groups "$VAULT" "$owner"

run install -m 0755 -o root -g root "$built" "$BIN.new"
run mv -f "$BIN.new" "$BIN"
run install -m 0644 -o root -g root "$here/loop-vault.service" /etc/systemd/system/loop-vault.service
run install -d -m 0700 -o root -g root "$KEYS"
run systemctl daemon-reload

if [[ -n $backup ]]; then
  # A new machine has no key, and another machine's doesn't open here. The new one takes its place
  # only once the store is written for it. Cut short between the two, the store doesn't open, as it
  # didn't before without its key: the same command again puts the file back.
  key=$KEY
  if ((dry)) || ! systemd-creds decrypt --name=server-key "$KEY" - >/dev/null 2>&1; then
    key=$KEY.new
    run rm -f "$key"
    new_key "$key"
  fi
  if ((dry)); then
    run systemctl stop loop-vault
    set_aside "$key"
    vault "$key" restore --store "$STORE"
  else
    printf '%s takes the place of every login the store holds now.\nIts recovery key: ' "$backup" >&3
    IFS= read -rs recovery <&3
    printf '\n' >&3
    # Stopped, so no change of its own is written over the file that goes back.
    active=$(systemctl is-active loop-vault || true)
    systemctl stop loop-vault
    set_aside "$key"
    if ! { printf '%s\n' "$recovery" && cat -- "$backup"; } | vault "$key" restore --store "$STORE"; then
      put_back
      [[ $active != active ]] || systemctl start loop-vault
      die "$backup wasn't put back: the line above says why. The store is as it was. Put that right and run this again. If the key doesn't open the file, check that you typed all of it."
    fi
    unset recovery
  fi
  [[ $key == "$KEY" ]] || run mv -f "$key" "$KEY"
  run sync "$KEY" "$KEYS"
  run rm -f "$UNSEEN.old" "$KEY.old"
elif ((make)); then
  # A key without a store opens nothing yet, so a setup cut short here starts over. Cut short once the
  # store is there, the key still has its first name, and the next run says what to do.
  run rm -f "$KEY" "$KEY.new" "$KEY.old" "$UNSEEN" "$UNSEEN.old"
  new_key "$UNSEEN"
  # On the disk before the store is, so that a power cut doesn't leave the store with an older key.
  run sync "$UNSEEN" "$KEYS"
  if ((dry)); then
    vault "$UNSEEN" make --store "$STORE"
  else
    recovery=$(vault "$UNSEEN" make --store "$STORE" </dev/null) ||
      die "there is no new store that can be used. The line above says why. Once that is put right, run this again."
    cat >&3 <<END

The store's recovery key, shown this once:

  $recovery

Write it down now, somewhere other than this machine: the setup isn't done until you have. With it
and a file downloaded from the Logins page, the logins can be put back if this machine is lost.
Without it they can't.

END
    unset recovery
  fi
  run mv -f "$UNSEEN" "$KEY"
  run sync "$KEY" "$KEYS"
fi

run systemctl enable loop-vault
run systemctl restart loop-vault

echo "setup.sh: done.${restart:+ Restart V3 Studio, so its server may ask the store: it runs as $owner, who is now in the $VAULT group.}" >&2
