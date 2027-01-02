#!/usr/bin/env bash
# Tries setup.sh and v3studio-update for real, as root on a machine with systemd. It makes users, units
# and a stand-in GitHub, so it runs only in the container that container.sh starts.
set -euo pipefail
if [[ ${UPDATE_TEST:-} != 1 || $EUID -ne 0 || -e /opt/v3studio ]]; then
  echo "update.sh: only for the container that container.sh starts" >&2
  exit 2
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
clone=/home/studio/v3studio
setup=$clone/loop/update/setup.sh
data=/home/studio/.v3studio/userdata
state=/var/lib/v3studio-update
out=/tmp/out

fail() {
  echo "FAIL: $*" >&2
  sed 's/^/  | /' "$out" >&2 || true
  for unit in v3studio v3studio-update v3studio-update-build; do
    journalctl --unit "$unit" --no-pager --output cat | tail -n 10 | sed "s/^/  $unit: /" >&2 || true
  done
  exit 1
}
trap 'fail "line $LINENO"' ERR
test_() { echo "- $*"; }
as_studio() { sudo -u studio -H -- "$@"; }
# Runs the command as the server's user does, and keeps what it says.
update() { as_studio sudo -n v3studio-update "$@" >"$out" 2>&1; }
refused() {
  local why=$1
  shift
  ! update "$@" || fail "it didn't refuse: $*"
  grep -q -- "$why" "$out" || fail "it refused for another reason than '$why'"
}
says() { grep -q -- "$1" "$out" || fail "it didn't say '$1'"; }
sql() { as_studio node --no-warnings -e '
  const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 5000 });
  for (const row of db.prepare(process.argv[2]).all()) console.log(Object.values(row).join(" "));' \
  "$data/statev2.sqlite" "$1"; }
installed() { basename "$(readlink /opt/v3studio/current)"; }
pid() { systemctl show --property MainPID --value "$1"; }
answer() { curl -fsS http://127.0.0.1:3774/.well-known/t3/environment; }
copies() { find "$state/copies" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort; }
# The server runs COMMIT, answers, and nothing of an update is left unfinished.
runs() {
  [[ $(installed) == "$1" ]] || fail "$(installed) is installed, not $1"
  systemctl is-active --quiet v3studio || fail "the server is stopped"
  answer >/dev/null || fail "the server doesn't answer"
  [[ ! -e $state/journal ]] || fail "it left its journal"
}

# --- The machine ---

work=/srv/work
commit() {
  git -C "$work" add -A
  git -C "$work" commit -qm "$1"
  git -C "$work" push -q origin HEAD:"${2:-main}"
  git -C "$work" rev-parse HEAD
}
behave() { echo "$1" >"$work/apps/server/behave.json"; }
program() { echo "$1" | tee "$work"/loop/{boxes,boxes/proxy,warden,vault}/version >/dev/null; }

git config --system safe.directory '*'
git config --system user.name Test
git config --system user.email test@example.com
git config --system init.defaultBranch main
git config --system url.file:///srv/repo.git.insteadOf https://github.com/owner/studio.git
mkdir -p /srv/checks /srv/tls "$work/apps/server"
git init -q --bare /srv/repo.git
git init -q "$work"
git -C "$work" remote add origin /srv/repo.git
mkdir -p "$work"/loop/{boxes/{proxy,image/browser},warden,vault,workflows}
cp -R "$here/.." "$work/loop/update"
cp "$here"/../../boxes/{home.sh,packages.sh} "$work/loop/boxes/"
cp -R "$here/../../boxes/image/packages" "$work/loop/boxes/image/"
cp "$here/../../boxes/image/browser/pins" "$work/loop/boxes/image/browser/"
cp "$here/server.mjs" "$work/apps/server/"
echo '{"packageManager":"pnpm@9.9.9"}' >"$work/package.json"
echo '{"type":"module"}' >"$work/apps/server/package.json"
printf 'node_modules\ndist\nprojects.json\n' >"$work/.gitignore"
echo 'dep: 1' >"$work/pnpm-lock.yaml"
echo '// workflows' >"$work/loop/workflows/ticket.ts"
echo '[Service]' >"$work/loop/warden/loop-warden.service"
cat >"$work/loop/boxes/setup.sh" <<'END'
#!/bin/bash
# Stands in for the boxes' setup: it notes who it is for, and that its programs are built.
set -euo pipefail
here=$(dirname "$0")
[[ $EUID == 0 && -x $here/target/release/loop-box && -x $here/proxy/target/release/loop-proxy ]]
[[ -x $here/../warden/target/release/loop-warden ]]
echo "$*" >/tmp/boxes-setup
END
# It runs from a fresh clone only if the real one does.
chmod --reference="$here/../../boxes/setup.sh" "$work/loop/boxes/setup.sh"
behave '{"migrations":1}'
program one
first=$(commit first)

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=api.github.com \
  -addext subjectAltName=DNS:api.github.com -keyout /srv/tls/key.pem -out /srv/tls/cert.pem 2>/dev/null
cp /srv/tls/cert.pem /usr/local/share/ca-certificates/standin.crt
update-ca-certificates >/dev/null 2>&1
echo '127.0.0.1 api.github.com' >>/etc/hosts
systemd-run --quiet --unit=standin-github /usr/local/bin/node "$here/github.mjs"

for name in loop-warden loop-proxy; do
  cat /usr/bin/sleep "$work/loop/warden/version" >"/usr/local/bin/$name"
  chmod 0755 "/usr/local/bin/$name"
  printf '[Service]\nExecStart=/usr/local/bin/%s infinity\nRestart=on-failure\n' "$name" \
    >"/etc/systemd/system/$name.service"
done

useradd --create-home --shell /bin/bash studio
as_studio git clone -q file:///srv/repo.git "$clone"
as_studio bash -c "cd $clone && npx --yes pnpm@9.9.9 install && node_modules/.bin/vp run"
echo 'a key' | as_studio tee "$clone/loop/workflows/projects.json" >/dev/null
as_studio mkdir -p "$data"
cat >/etc/systemd/system/v3studio.service <<END
[Service]
User=studio
ExecStart=/usr/local/bin/node $clone/apps/server/dist/bin.mjs serve --no-browser /home/studio
Environment=T3CODE_WORKFLOWS=$clone/loop/workflows
Restart=always
RestartSec=1
StartLimitIntervalSec=0
END
systemctl daemon-reload
systemctl start loop-warden loop-proxy v3studio
timeout 20 bash -c 'until curl -fs -o /dev/null http://127.0.0.1:3774/.well-known/t3/environment; do sleep 0.2; done'

# --- The setup ---

test_ "the setup writes its config first, then moves the server to root's folder"
"$setup" >"$out" 2>&1 || fail "the setup's first run"
[[ ! -e /etc/sudoers.d/v3studio-update ]] || fail "it went on before its config was read"
sed -i -e 's#^REPO=.*#REPO=owner/studio#' -e 's#/home/OWNER#/home/studio#' -e 's#^BOX_USER=.*#BOX_USER=#' \
  -e 's#^START_SECONDS=.*#START_SECONDS=15#' /etc/v3studio-update.conf
"$setup" >"$out" 2>&1 || fail "the setup's second run"
systemctl restart v3studio
sleep 2
runs "$first"
answer | grep -q '"workflows":"/opt/v3studio/current/loop/workflows"' || fail "the workflow files aren't root's"
says "sets LOOP_PROJECTS to its path"
[[ ! -e /opt/v3studio/current/loop/workflows/projects.json ]] || fail "it copied the user's own config"
[[ -z $(find /opt/v3studio ! -user root -o ! -type l -perm /022) ]] || fail "others can change the server"
"$setup" >"$out" 2>&1 || fail "the setup run again"
runs "$first"
sql "INSERT INTO workflow_runs VALUES ('run-1', 'A made-up ticket', 'running', NULL)"
sql "INSERT INTO notes VALUES ('from the first version')"

test_ "the sudo rule lets the user run this command alone"
! as_studio sudo -n true 2>/dev/null || fail "the user can run anything as root"
! as_studio sudo -n /bin/bash /usr/local/sbin/v3studio-update 2>/dev/null || fail "the user can name a shell"
! as_studio sudo -n BASH_ENV=/tmp/x v3studio-update --recover 2>/dev/null || fail "the user can set root's environment"

# --- What it refuses ---

echo 'dep: 2' >"$work/pnpm-lock.yaml"
program two
second=$(commit second)

test_ "it takes nothing but a commit"
for bad in main "${second:0:12}" "$clone" ../../x "$second;id" "--inside" "--after" "${second^^}"; do
  refused usage "$bad"
done
refused usage --inside update 0 0 "$second" 0
# A unit with this one's name, but not in its place, as in a user's own systemd; and what the server's
# user may have left running in the real one.
for slice in other system; do
  mode="--after a[\$(touch\${IFS}/tmp/evil-ran)]"
  # shellcheck disable=SC2086 # The words of one command.
  ! systemd-run --quiet --wait --collect --pipe --slice="$slice.slice" --unit=v3studio-update --uid=studio \
    --expand-environment=no /usr/bin/sudo -n v3studio-update $mode >"$out" 2>&1 || fail "it took $mode in $slice.slice"
  says usage
done
# Each guard without the one before it: root's own process in the wrong place, and in the right one.
as_unit() {
  # shellcheck disable=SC2016 # It must stay unexpanded.
  systemd-run --quiet --wait --collect --pipe --slice="$1.slice" --unit=v3studio-update \
    --expand-environment=no /usr/local/sbin/v3studio-update --after 'a[$(touch${IFS}/tmp/evil-ran)]' >"$out" 2>&1
}
! as_unit other || fail "it took another unit for its own"
says usage
as_unit system || fail "its own unit can't reach what runs after the work"
[[ ! -e /tmp/evil-ran ]] || fail "it ran its argument as root"
refused usage "$second" "$first"
refused usage --old-database "$second"

test_ "it refuses a commit that isn't on main, or whose checks aren't all green"
git -C "$work" checkout -q -b aside
echo x >"$work/aside"
aside=$(commit aside aside)
git -C "$work" checkout -q main
refused "isn't on main" "$aside"
refused "knows no such commit" 0123456789012345678901234567890123456789
checks() { echo "$1" >"/srv/checks/$second"; }
checks '{"suite":"failure","runs":[["Build","success"],["Test","failure"]]}'
refused "failure Test" "$second"
checks '{"suite":null,"runs":[["Build","success"]]}'
refused "github-actions is in_progress" "$second"
checks '{"runs":[["Build","success"],["Test",null]]}'
refused "in_progress Test" "$second"
many=$(printf '["Build","success"],%.0s' {1..1000})
checks "{\"runs\":[${many}[\"Last\",\"failure\"]]}"
refused "failure Last" "$second"
checks '{"runs":[]}'
refused "ran no check" "$second"
checks '{"runs":[["Release","skipped"]]}'
refused "ran no check" "$second"
checks '{"state":"failure"}'
refused "commit statuses: failure" "$second"
checks '{"runs":[["Build","success"],["Release","skipped"]]}'
runs "$first"

test_ "a dry run names each step and does none"
before=$(pid v3studio)
update --dry-run "$second" || fail "the dry run"
for step in "would: Fetch and build" "would: Stop" "would: Copy" "would: Put in" "would: Start"; do says "$step"; done
[[ $(pid v3studio) == "$before" && -z $(copies) && ! -e /opt/v3studio/versions/$second ]] || fail "it did something"
runs "$first"

test_ "a log that can't be written skips no step"
bash -c '. /usr/local/sbin/v3studio-update; step x' >/dev/full 2>/dev/null || fail "it took a step for a dry run's"

# --- An update ---

test_ "a caller's environment and folders change nothing of what is built; a new lockfile's packages come along"
evil=/home/studio/evil
as_studio mkdir -p "$evil/bin"
for name in git npx node cargo curl systemctl systemd-run runuser bash; do
  printf '#!/bin/bash\ntouch /tmp/evil-ran\n' | as_studio tee "$evil/bin/$name" >/dev/null
done
as_studio chmod -R +x "$evil/bin"
echo 'touch /tmp/evil-ran' | as_studio tee "$evil/env" >/dev/null
echo 'url = "file:///etc/passwd"' | as_studio tee "$evil/.curlrc" >/dev/null
printf '[url "%s"]\n\tinsteadOf = https://github.com/owner/studio.git\n' "$evil" | as_studio tee "$evil/.gitconfig" >/dev/null
echo '{"packageManager":"evil"}' | as_studio tee "$evil/package.json" >/dev/null
warden=$(pid loop-warden)
as_studio env -C "$evil" HOME="$evil" PATH="$evil/bin:/usr/bin:/bin" BASH_ENV="$evil/env" ENV="$evil/env" \
  NODE_OPTIONS="--require=$evil/env" GIT_DIR="$evil" GIT_CONFIG_GLOBAL="$evil/.gitconfig" CURL_HOME="$evil" \
  XDG_CONFIG_HOME="$evil" CARGO_HOME="$evil" LD_PRELOAD="$evil/env" REPO=evil/evil CONFIG="$evil/env" \
  /usr/bin/sudo -n v3studio-update "$second" >"$out" 2>&1 || fail "the update"
[[ ! -e /tmp/evil-ran ]] || fail "it ran something of the caller's"
runs "$second"
answer | grep -q '"dep":"2"' || fail "the server runs with the old lockfile's package"
diff -r --exclude={node_modules,dist,bin,.git} "$work" /opt/v3studio/current >&2 || fail "what is in isn't the commit"
cmp -s /usr/local/bin/loop-warden "/opt/v3studio/current/bin/loop-warden" || fail "the warden is the old one"
[[ $(pid loop-warden) != "$warden" ]] || fail "the warden wasn't restarted"
[[ ! -e /usr/local/libexec/loop-box/loop-box ]] || fail "it installed a launcher this machine never had"
[[ $(sql 'SELECT note FROM notes') == 'from the first version' ]] || fail "the database changed"
[[ $(copies) == *-"$first" ]] || fail "no copy of $first"
[[ $(stat -c '%U %a' "$state/copies") == 'root 700' ]] || fail "others can read the copies"
update "$second" || fail "the same commit again"
says "is what is installed"
refused "use --back" "$first"
touch /srv/checks/no-compare
refused "GitHub didn't answer" "$first"
rm /srv/checks/no-compare

test_ "a build that fails, or leaves more than files, changes nothing"
before=$(pid v3studio)
touch "$work/fail-build"
unbuilt=$(commit unbuilt)
refused "the build failed" "$unbuilt"
rm "$work/fail-build"
for odd in 'ln -s /etc/passwd out' 'ln -s ../../../../x out' 'mkfifo out'; do
  echo "$odd" >"$work/odd-output"
  refused "the build left" "$(commit odd)"
done
rm "$work/odd-output"
[[ $(pid v3studio) == "$before" ]] || fail "it touched the server"
runs "$second"
[[ $(find /opt/v3studio/versions -mindepth 1 -maxdepth 1 | wc -l) == 2 ]] || fail "it left a version"

# --- Agents at work, and a second update ---

behave '{"migrations":2}'
third=$(commit third)
test_ "it waits for a paid experiment until that has stopped, also one whose run was cancelled"
sql "INSERT INTO workflow_runs VALUES ('run-paid', 'Paid experiment: made up', 'cancelled', '2026-01-01')"
sql "INSERT INTO workflow_store VALUES ('at-work/paid-experiment/run-paid', '{\"run\":\"run-paid\"}')"
sql "INSERT INTO workflow_store VALUES ('at-work0/not-one', '{\"run\":\"run-paid\"}')"
refused 'still at work' --wait 0 "$third"
says 'run "Paid experiment: made up"'
[[ $(pid v3studio) == "$before" ]] || fail "it touched the server"
sql "DELETE FROM workflow_store WHERE key LIKE 'at-work/%'"

test_ "it waits for agents, names them, and lets no second update in"
sql "INSERT INTO workflow_steps VALUES ('run-1', 'build', 'agent', 'running')"
sql "INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'A made-up thread')"
sql "INSERT INTO orchestration_v2_projection_runs VALUES ('t1', 'running')"
refused 'still at work' --wait 0 "$third"
says 'workflow step build of "A made-up ticket"'
says 'thread "A made-up thread"'
[[ $(pid v3studio) == "$before" ]] || fail "it touched the server"
as_studio sudo -n v3studio-update "$third" >/tmp/waiting 2>&1 &
waiting=$!
timeout 60 bash -c 'until grep -q "Waiting for" /tmp/waiting; do sleep 0.2; done' || fail "it didn't wait"
refused "another update is at work" "$third"
# Its caller goes, as one that runs under the server does.
pkill -KILL -f "v3studio-update $third" || fail "its caller had gone"
wait "$waiting" 2>/dev/null || true
sql "UPDATE workflow_steps SET status = 'completed'"
sql "UPDATE orchestration_v2_projection_runs SET status = 'completed'"
finished() { timeout 90 bash -c 'while systemctl show -P ActiveState v3studio-update | grep -qv inactive; do sleep 0.3; done'; }
finished || fail "it didn't end"
runs "$third"
[[ $(sql 'SELECT count(*) FROM effect_sql_migrations') == 2 ]] || fail "the database step didn't run"

# --- The way back ---

# Tries a commit that can't stay, and checks that all is as it was before.
goes_back() {
  local bad=$1 program
  program=$(sha256sum /usr/local/bin/loop-warden)
  sql "INSERT INTO notes VALUES ('before $bad')"
  "${@:2}" "$bad"
  runs "$third"
  [[ $(sql "SELECT count(*) FROM notes WHERE note = 'before $bad'") == 1 ]] || fail "the old database isn't back"
  [[ $(sql 'SELECT count(*) FROM effect_sql_migrations') == 2 ]] || fail "the new database stayed"
  [[ $(sha256sum /usr/local/bin/loop-warden) == "$program" ]] || fail "the new warden stayed"
  systemctl is-active --quiet loop-warden loop-proxy || fail "a service of the loop is stopped"
  [[ ! -e $data/.update-restore ]] || fail "it left what it had unpacked"
  compgen -G "$data/update-replaced-*/statev2.sqlite" >/dev/null || fail "it didn't keep what it replaced"
  [[ $(copies | wc -l) == 2 ]] || fail "an update that didn't stay left a copy"
}
behave '{"migrations":3,"crash":true}'
program three
crash=$(commit crash)
test_ "a version that doesn't start goes back, with the old database"
as_studio ln -s /etc "$data/.update-restore"
goes_back "$crash" refused "didn't start and answer"
says "MigrationError"
[[ ! -e /etc/statev2.sqlite ]] || fail "root followed the user's link"

test_ "killed while it waits for the new version, it still goes back"
behave '{"migrations":3,"hang":true}'
hang=$(commit hang)
killed() {
  as_studio sudo -n v3studio-update "$1" >"$out" 2>&1 &
  local front=$!
  timeout 60 bash -c "until grep -qs started $state/journal; do sleep 0.1; done" || fail "it never started $1"
  if [[ $1 == "$hang" ]]; then sleep 2; else
    timeout 20 bash -c 'until curl -fs -o /dev/null http://127.0.0.1:3774/.well-known/t3/environment; do sleep 0.1; done'
  fi
  systemctl kill --signal=KILL --kill-whom=main v3studio-update
  finished || fail "it didn't end"
  wait "$front" && fail "it said all went well"
  true
}
goes_back "$hang" killed

test_ "killed just after it answered, a version that then crashes still goes back"
behave '{"migrations":3,"brief":true}'
goes_back "$(commit brief)" killed

test_ "a warden that doesn't start goes back, with the database untouched"
behave '{"migrations":2}'
program four
fourth=$(commit fourth)
printf '[Service]\nExecStartPre=/bin/sh -c "! grep -q four /usr/local/bin/loop-warden"\n' |
  install -D -m 0644 /dev/stdin /etc/systemd/system/loop-warden.service.d/test.conf
systemctl daemon-reload
refused "a service of the loop didn't start" "$fourth"
runs "$third"
systemctl is-active --quiet loop-warden || fail "the warden is stopped"
rm /etc/systemd/system/loop-warden.service.d/test.conf
systemctl daemon-reload

test_ "a file of root's that the user links to isn't copied"
(umask 077 && echo only-for-root >/etc/for-root)
as_studio ln -s /etc/for-root "$data/settings.json"
refused "Permission denied" "$fourth"
runs "$third"
! grep -rqs only-for-root "$state/copies" || fail "it copied root's file"
as_studio rm -f "$data/settings.json"
update "$fourth" || fail "the update without the link"
runs "$fourth"

# --- Going back on purpose ---

test_ "going back keeps today's database when no step was added, and else asks for the old one by name"
sql "INSERT INTO notes VALUES ('with the fourth')"
update --back "$third" || fail "going back"
runs "$third"
[[ $(sql "SELECT count(*) FROM notes WHERE note = 'with the fourth'") == 1 ]] || fail "it took the old database"
refused "With --old-database" --back "$second"
runs "$third"
refused "there is no copy" --back "$aside"
update --old-database --back "$second" || fail "going back with the old database"
says "go back"
runs "$second"
[[ $(sql 'SELECT count(*) FROM effect_sql_migrations') == 1 ]] || fail "the old database isn't back"
[[ $(sql "SELECT count(*) FROM notes WHERE note = 'with the fourth'") == 0 ]] || fail "it kept today's notes"
grep -aq 'with the fourth' "$state/copies/$(copies | tail -n 1)/data.tar" || fail "today's database isn't in a copy"
[[ $(copies | wc -l) == 3 ]] || fail "it keeps $(copies | wc -l) copies"

test_ "a version whose workflow list is empty stays, and it says so"
behave '{"migrations":2,"emptyList":true}'
fifth=$(commit fifth)
status=0
update "$fifth" || status=$?
[[ $status == 3 ]] || fail "it ended with $status"
says "WORKFLOWS DON'T WORK"
runs "$fifth"
[[ $(copies | wc -l) == 3 ]] || fail "it keeps $(copies | wc -l) copies"

test_ "a commit with another unit file stops, until the setup has run from it"
echo '# changed' >>"$work/loop/warden/loop-warden.service"
behave '{"migrations":2}'
unit=$(commit unit)
refused "loop/warden/loop-warden.service" "$unit"
runs "$fifth"
# The lines the card shows, as the owner pastes them.
fresh=/home/studio/v3studio-${unit:0:7}
as_studio git clone -q --filter=blob:none https://github.com/owner/studio.git "$fresh"
as_studio git -C "$fresh" checkout -q --detach "$unit"
# As strict as sudo's own files: the setup checks them all.
install -m 0440 /dev/stdin /etc/sudoers.d/test-owner <<<'studio ALL=(ALL) NOPASSWD: ALL'
! as_studio "$fresh/loop/update/setup-version.sh" "$fifth" >"$out" 2>&1 || fail "it took another commit's checkout"
says "isn't at $fifth"
as_studio "$fresh/loop/update/setup-version.sh" "$unit" >"$out" 2>&1 || fail "the setup from the new checkout"
rm /etc/sudoers.d/test-owner
[[ $(cat /tmp/boxes-setup) == studio ]] || fail "the boxes' setup wasn't run for the server's user"
cmp -s /var/lib/v3studio-update/units /opt/v3studio/units || fail "the list V3 Studio reads is another one"
as_studio test -r /opt/v3studio/units || fail "the server's user can't read the list of unit files"
update "$unit" || fail "the update after the setup"
runs "$unit"

test_ "a setup from an older checkout than what runs changes nothing"
! as_studio git -C "$clone" cat-file -e "$unit" 2>/dev/null || fail "the older checkout knows the version that runs"
# Without the leave to read others' checkouts that this test gives git: the setup sees to that itself.
! GIT_CONFIG_NOSYSTEM=1 "$setup" >"$out" 2>&1 || fail "it set up an older version"
says "is older than what the server runs"
git clone -q /srv/repo.git /root/older
git -C /root/older checkout -q --detach "$fifth"
! /root/older/loop/update/setup.sh >"$out" 2>&1 || fail "it set up an older version from root's own checkout"
says "is older than what the server runs"
as_studio git -C "$clone" fetch -q origin
! as_studio "$clone/loop/update/setup-version.sh" "$(as_studio git -C "$clone" rev-parse HEAD)" >"$out" 2>&1 ||
  fail "it set up an older version from the card's lines"
says "the server runs a newer version by now"
cmp -s /var/lib/v3studio-update/units /opt/v3studio/units || fail "the list of unit files changed"

# --- After a power cut ---

# As a cut leaves it: the journal at a stage, and the server started again by the machine.
cut_at() { printf 'STAGE=%s\nCOPY=%s\n' "$1" "$2" >"$state/journal"; }
newest=$(copies | tail -n 1)

test_ "cut before the server's link moved, it leaves the database, and nothing half unpacked"
as_studio mkdir "$data/.update-restore"
sql "INSERT INTO notes VALUES ('before the link')"
cut_at switching "20200101T000000Z-$unit"
update --recover || fail "the recovery"
runs "$unit"
[[ $(sql "SELECT count(*) FROM notes WHERE note = 'before the link'") == 1 ]] || fail "the database changed"
[[ ! -e $data/.update-restore ]] || fail "it left what it had unpacked"

test_ "cut while the server's link moved, it puts back the old version, with the old database"
sql "INSERT INTO notes VALUES ('after the cut')"
systemctl stop v3studio
cut_at switching "$newest"
update --recover || fail "the recovery"
runs "$fifth"
[[ $(sql "SELECT count(*) FROM notes WHERE note = 'after the cut'") == 0 ]] || fail "the old database isn't back"
grep -aq 'after the cut' "$data/update-replaced-$newest-1"/* || fail "it didn't keep what it replaced"

test_ "cut while a database went back, it starts over although the server answers, and keeps what was there"
update "$unit" || fail "the update again"
newest=$(copies | tail -n 1)
sql "INSERT INTO notes VALUES ('on a database half back')"
as_studio mkdir "$data/update-replaced-$newest-1"
as_studio mkdir "$data/.update-restore"
cut_at restoring "$newest"
refused "cut short" --dry-run "$fifth"
update --recover || fail "the recovery"
runs "$fifth"
[[ $(sql "SELECT count(*) FROM notes WHERE note = 'on a database half back'") == 0 ]] || fail "the database isn't back"
grep -aq 'on a database half back' "$data/update-replaced-$newest-2"/* || fail "it didn't keep what was there"

test_ "a server that doesn't come back isn't forgotten, and no database is begun in place of a lost one"
update "$unit" || fail "the update again"
newest=$(copies | tail -n 1)
printf '[Service]\nExecStartPre=/bin/false\n' |
  install -D -m 0644 /dev/stdin /etc/systemd/system/v3studio.service.d/test.conf
systemctl daemon-reload
systemctl stop v3studio
cut_at started "$newest"
refused "THE SERVER IS NOT BACK" --recover
grep -q STAGE=undone "$state/journal" || fail "it forgot"
rm /etc/systemd/system/v3studio.service.d/test.conf
systemctl daemon-reload
systemctl stop v3studio
mv "$state/copies/$newest" /srv/copy
as_studio mkdir "$data/away"
as_studio bash -c "mv $data/statev2.sqlite* $data/away/"
for stage in stopping switching restoring; do
  cut_at "$stage" "$newest"
  refused "begin an empty one" --recover
  [[ ! -e $data/statev2.sqlite ]] || fail "it began an empty database"
done
mv /srv/copy "$state/copies/$newest"
update --recover || fail "the recovery"
runs "$fifth"
[[ $(sql "SELECT count(*) FROM notes WHERE note = 'from the first version'") == 1 ]] || fail "the database isn't back"

echo "update.sh: passed"
