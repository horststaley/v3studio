#!/usr/bin/env bash
# Has this machine take the unit and sudo files of a newer version, which v3studio-update never installs.
# The card of an update that needs the server's password shows the lines that run it. See README.md.
#
#   loop/update/setup-version.sh COMMIT
#
# Run it as the user V3 Studio runs as, from a fresh checkout of COMMIT. It builds as that user what the
# setups install, then runs them with sudo, which asks for the password.
set -euo pipefail

die() {
  echo "setup-version.sh: $*" >&2
  exit 1
}
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || die "usage: $0 COMMIT"
commit=$1
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ $(git rev-parse HEAD) == "$commit" ]] || die "$PWD isn't at $commit"

# shellcheck source=config.example source-path=SCRIPTDIR
. /etc/v3studio-update.conf
owner=$(systemctl show --property User --value "$SERVICE")
[[ $(id -un) == "$owner" ]] || die "run it as $owner, the user V3 Studio runs as"
installed=$(basename "$(readlink /opt/v3studio/current)")
if [[ $commit != "$installed" ]] && git merge-base --is-ancestor "$commit" "$installed" 2>/dev/null; then
  die "the server runs a newer version by now, so nothing changed"
fi

crates=(loop/boxes loop/boxes/proxy loop/warden)
vault=0
if [[ -e /etc/systemd/system/loop-vault.service ]]; then
  vault=1
  crates+=(loop/vault)
fi
for crate in "${crates[@]}"; do
  echo "Building $crate"
  PATH=$PATH:$BUILD_PATH CARGO_TARGET_DIR=$PWD/$crate/target \
    cargo build --release --locked --manifest-path "$crate/Cargo.toml"
done

sudo loop/boxes/setup.sh "$owner"
((!vault)) || sudo loop/vault/setup.sh "$owner"
# Last, as it notes that this machine has the files.
sudo loop/update/setup.sh
echo "Done. V3 Studio can put this version on the server now."
