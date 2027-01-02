#!/usr/bin/env bash
# Sets up v3studio-update, v3studio-project and v3studio-root, run by the owner as root. See README.md.
#
#   sudo ./setup.sh
#
# The first run writes /etc/v3studio-update.conf and stops, for the owner to read it. The next one
# does the rest. Safe to run again, and to be run again from a checkout whose unit or sudo files
# changed, after loop/boxes/setup.sh: it notes which ones this machine has.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
cd /
# shellcheck source=v3studio-update source-path=SCRIPTDIR
. "$here/v3studio-update"

[[ $# == 0 ]] || die "usage: sudo $0"
[[ $EUID == 0 ]] || die "run it with sudo"
for tool in curl git flock systemd-run runuser visudo; do
  command -v "$tool" >/dev/null || die "install $tool first"
done

if [[ ! -e $CONFIG ]]; then
  install -m 0644 "$here/config.example" "$CONFIG"
  say "Wrote $CONFIG. Put this machine's values in it, then run this again."
  exit 0
fi
read_config
[[ $server_user =~ ^[a-z_][a-z0-9_-]*$ ]] || die "sudo's file can't name the user $server_user"

id -u "$BUILDER" >/dev/null 2>&1 ||
  useradd --system --user-group --no-create-home --home-dir "$WORK" --shell /usr/sbin/nologin "$BUILDER"
[[ $(id -nG "$BUILDER") == "$BUILDER" ]] || die "$BUILDER must be in no group but its own"
install -d -m 0700 "$STATE" "$STATE/copies"
install -d -m 0755 "$WORK" "$ROOT" "$ROOT/versions"
install -d -m 0750 -g "$(id -g "$server_user")" "$LOGS" /var/log/v3studio-project
install -d -m 0700 /var/lib/v3studio-project
exec 9>"$LOCK"
flock -n 9 || die "an update is at work"
# An older checkout would note older unit files and install older commands. It may not know the version
# that runs, so GitHub says which is older, as for an update. One GitHub doesn't know can't be compared.
commit=
if [[ -L $ROOT/current && -e $repo/.git ]]; then
  # As root, whoever's checkout it is: this script is from it, too.
  commit=$(git -c safe.directory='*' -C "$repo" rev-parse HEAD) || die "can't read what $repo is at; nothing changed"
fi
if [[ -n $commit && $commit != "$(installed_commit)" ]]; then
  compared="compare/$(installed_commit)...$commit?per_page=1"
  code=$(github "$compared" --no-fail -o /dev/null -w '%{http_code}') || die "GitHub didn't answer; nothing changed"
  if [[ $code != 404 ]]; then
    place=$(github "$compared" | json d.status) || die "GitHub didn't answer; nothing changed"
    [[ $place != behind ]] || die "$repo is older than what the server runs; nothing changed"
  fi
fi

# The version the server runs now, moved out of the folder its user can change. What the user hands
# over is unpacked as the build account and taken like a build. Only files git tracks go, with what
# was built from them, so no config or key left in the checkout does.
exec_start=$(systemctl show --property ExecStart --value "$SERVICE" | sed -n 's/.*argv\[\]=\([^;]*[^; ]\) *;.*/\1/p')
[[ $exec_start == *"/apps/server/dist/bin.mjs"* ]] || die "$SERVICE doesn't start an apps/server/dist/bin.mjs"
if [[ $exec_start != *" $ROOT/current/apps/server/dist/bin.mjs"* ]]; then
  clone=${exec_start%%/apps/server/dist/bin.mjs*}
  clone=${clone##* }
  if [[ ! -e $ROOT/current ]]; then
    commit=$(as_server git -C "$clone" rev-parse HEAD </dev/null)
    [[ $commit =~ ^[0-9a-f]{40}$ ]] || die "$clone is on no commit"
    say "Copying the server that runs now, $commit, from $clone to $ROOT"
    new_work
    # shellcheck disable=SC2016 # The user's shell expands these, not root's.
    as_server bash -c 'set -euo pipefail; cd "$1"
      { git ls-files -z -- . ":!.repos"; printf "%s\0" apps/server/dist
        find . -path ./.repos -prune -o -name node_modules -prune -print0; } |
        tar -cf - --null --ignore-failed-read --files-from -' files "$clone" </dev/null |
      runuser -u "$BUILDER" -- bash -c 'mkdir "$1" && tar -xf - -C "$1"' unpack "$WORK/work/src"
    [[ -f $WORK/work/src/apps/server/dist/bin.mjs ]] || die "$clone holds no built server"
    [[ -d $ROOT/versions/$commit ]] || take "$WORK/work/src" "$ROOT/versions/$commit"
    ln -sfn "versions/$commit" "$ROOT/current"
    new_work
  fi
  install -d -m 0755 "/etc/systemd/system/$SERVICE.d"
  cat >"/etc/systemd/system/$SERVICE.d/$NAME.conf" <<END
# Written by loop/update/setup.sh: the server and its workflow files, from the folder only root changes.
[Service]
ExecStart=
ExecStart=${exec_start//"$clone/apps/"/"$ROOT/current/apps/"}
Environment=T3CODE_WORKFLOWS=$ROOT/current/loop/workflows
END
  systemctl daemon-reload
  if as_server test -e "$clone/loop/workflows/projects.json" </dev/null; then
    say "Note: $clone/loop/workflows/projects.json isn't found by itself any more. Unless $SERVICE sets" \
      "LOOP_PROJECTS to its path, no ticket starts a workflow."
  fi
  say "$SERVICE starts from $ROOT/current from its next start on. When no agent is at work:" \
    "sudo systemctl restart $SERVICE"
fi

(units_of "$repo") >"$STATE/units.new"
mv -f "$STATE/units.new" "$STATE/units"
# The same for the server's user to read, so V3 Studio can say beforehand that an update needs the password.
install -m 0644 "$STATE/units" "$ROOT/units"
lib=/usr/local/libexec/v3studio-project
install -d -m 0755 "$lib" "$lib/image" "$lib/image/packages" "$lib/image/browser"
install -m 0644 "$here/project-settings.mjs" "$here/../boxes/home.sh" "$here/../boxes/packages.sh" "$lib/"
install -m 0644 "$here/../boxes/image/packages/"* "$lib/image/packages/"
install -m 0644 "$here/../boxes/image/browser/pins" "$lib/image/browser/"
# What each project's own workspace is made of, which v3studio-project keeps.
[[ -e /var/lib/v3studio-project/workspaces.json ]] ||
  install -m 0644 /dev/stdin /var/lib/v3studio-project/workspaces.json <<<'{}'
install -d -m 0750 -g "$(id -g "$server_user")" /var/log/v3studio-root
install -d -m 0700 /var/lib/v3studio-root /var/lib/v3studio-root/runs
for name in v3studio-update v3studio-project v3studio-root; do
  install -m 0755 "$here/$name" "/usr/local/sbin/$name"
  sudoers=$(mktemp)
  sed "s/^OWNER /$server_user /" "$here/$name.sudoers" >"$sudoers"
  visudo --check --quiet --file "$sudoers"
  install -m 0440 "$sudoers" "/etc/sudoers.d/$name"
  rm -f "${sudoers:?}"
done
visudo --check --quiet
say "Done. $server_user can now run: sudo v3studio-update COMMIT, sudo v3studio-project add RUN, and" \
  "sudo v3studio-root run RUN, which runs nothing until you add your phone: loop/update/README.md"
