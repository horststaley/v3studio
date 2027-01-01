#!/usr/bin/env bash
# Tries setup.sh and v3studio-project for real, as root on a machine with systemd, with the loop's own
# warden, proxy and launcher. GitHub, V3 Studio, home.sh and packages.sh are stand-ins. It makes users and
# units, so it runs only in the container that container.sh starts.
set -euo pipefail
if [[ ${UPDATE_TEST:-} != 1 || $EUID -ne 0 || -e /opt/v3studio ]]; then
  echo "project.sh: only for the container that container.sh starts" >&2
  exit 2
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
loop=$here/../..
cards=$loop/warden/tests/project-cards.json
state=/var/lib/v3studio-project
database=/home/studio/.v3studio/userdata/statev2.sqlite
policy=/var/lib/loop-warden/policies/project-engine.cedar
image=/var/lib/loop-homes/example/engine/disk.img
settings=(/var/lib/loop-warden/config.json /var/lib/loop-proxy/config.json /usr/local/libexec/loop-box/config.json)
out=/tmp/out

fail() {
  echo "FAIL: $*" >&2
  sed 's/^/  | /' "$out" >&2 || true
  for unit in v3studio loop-warden loop-proxy v3studio-project; do
    journalctl --unit "$unit" --no-pager --output cat | tail -n 10 | sed "s/^/  $unit: /" >&2 || true
  done
  exit 1
}
trap 'fail "line $LINENO"' ERR
test_() { echo "- $*"; }
as_studio() { sudo -u studio -H -- "$@"; }
# As the server's user, without a password. Going back takes one, so that is run by root.
project() {
  if [[ ${1:-} == back ]]; then sudo -n v3studio-project "$@"; else as_studio sudo -n v3studio-project "$@"; fi >"$out" 2>&1
}
says() { grep -q -- "$1" "$out" || fail "it didn't say '$1'"; }
sql() { as_studio node --no-warnings -e \
  'new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 5000 }).exec(process.argv[2])' "$database" "$1"; }
pids() { systemctl show --property MainPID --value loop-warden loop-proxy | xargs; }
ask() { node "$here/ask.mjs" "$cards" "$@" >/srv/loop/step.json; }
kept() { sha256sum "${settings[@]}"; stat -c '%U %a %n' "${settings[@]}"; }
# The command ends with $1 and says $2, and the server is as it was: its files, and its services.
unchanged() {
  local ends=$1 why=$2 before running status=0
  shift 2
  before=$(kept) running=$(pids)
  project "$@" || status=$?
  [[ $status == "$ends" ]] || fail "it ended with $status, not $ends"
  says "$why"
  is_as_before "$before"
  [[ $(pids) == "$running" ]] || fail "it restarted a service"
}
is_as_before() {
  [[ $(kept) == "$1" ]] || fail "a file of settings changed"
  [[ ! -e $policy && ! -e $image ]] || fail "it left a part of the project"
  [[ ! -e $state/journal ]] || fail "it left its journal"
  [[ -z $(find /var/lib/loop-warden /var/lib/loop-proxy /usr/local/libexec/loop-box -name '*.new') ]] || fail "it left a new file"
  systemctl is-active --quiet loop-warden loop-proxy || fail "a service of the loop is stopped"
}

# --- The machine ---

for user in loop-warden loop-proxy; do useradd --system --user-group --shell /usr/sbin/nologin "$user"; done
useradd --create-home --shell /bin/bash studio
useradd --create-home --shell /usr/sbin/nologin loop-agent
install -d -o studio -g studio /home/demo/engine
engine() { as_studio git -C /home/demo/engine -c user.name=Demo -c user.email=demo@example.com "$@"; }
engine init --quiet
install -d -m 0700 -o loop-warden -g loop-warden /var/lib/loop-warden /var/lib/loop-warden/policies
install -d -m 0700 -o loop-proxy -g loop-proxy /var/lib/loop-proxy /var/lib/loop-proxy/log /var/lib/loop-proxy/credentials
install -d /usr/local/libexec/loop-box /srv/loop
install -m 0755 "$loop/bin/loop-warden" "$loop/bin/loop-proxy" /usr/local/bin/
install -m 0755 "$loop/bin/loop-box" /usr/local/libexec/loop-box/
echo 'd /run/loop-proxy 2710 loop-proxy loop-agent -' >/etc/tmpfiles.d/loop-proxy.conf
systemd-tmpfiles --create /etc/tmpfiles.d/loop-proxy.conf

private() { install -m 0600 -o "$1" -g "$1" /dev/stdin "$2"; }
openssl genrsa -traditional 2048 2>/dev/null | private loop-warden /var/lib/loop-warden/app.pem
echo studio-read-token-0123 | private loop-warden /var/lib/loop-warden/studio-token
echo made-up-key-0123456789 | private loop-proxy /var/lib/loop-proxy/credentials/model
private loop-warden /var/lib/loop-warden/policies/base.cedar <<<'permit (principal, action == Loop::Action::"comment", resource in Loop::Repo::"example/other");'
private loop-warden "${settings[0]}" <<END
{ "callers": [$(id -u studio)], "proxies": [$(id -u loop-proxy)],
  "github": { "api": "http://127.0.0.1:3774/api/v3", "client_id": "42", "installations": { "example": 99 },
    "private_key": "/var/lib/loop-warden/app.pem" },
  "studio": { "url": "http://127.0.0.1:3774", "token": "/var/lib/loop-warden/studio-token" },
  "daily_floors": { "other-id": 5000000 },
  "gate": { "confirmed_sessions": ["phone"], "reviewers": 2,
    "repos": { "example/other": { "required_checks": ["Check"] } } } }
END
private loop-proxy "${settings[1]}" <<END
{ "callers": [$(id -u loop-agent)], "warden_socket": "/run/loop-warden/sock", "run_dir": "/run/loop-proxy",
  "log": "/var/lib/loop-proxy/log/hosts.log", "projects": { "example/other": "default" },
  "routes": { "npm": { "upstream": "https://registry.npmjs.org" },
    "model": { "upstream": "https://api.anthropic.com",
      "credential": { "header": "x-api-key", "file": "/var/lib/loop-proxy/credentials/model" },
      "usage": { "api": "anthropic", "reserve_usd_micros": 2000000,
        "prices": { "model-a": { "input": 1, "output": 1 } } } } },
  "allowlists": { "default": { "routes": ["npm", "model"] } } }
END
digest() { printf 'localhost/box@sha256:%064d' "$1"; }
cat >"${settings[2]}" <<END
{ "agent_user": "loop-agent", "owner_uid": $(id -u studio), "warden_socket": "/run/loop-warden/sock",
  "proxy_socket": "/run/loop-proxy/control.sock", "sudo": "/usr/bin/sudo", "podman": "/usr/bin/podman",
  "homes": "/var/lib/loop-homes",
  "providers": { "claude": { "host_program": "/usr/bin/true", "box_program": "/usr/bin/true" } },
  "workspaces": [{ "name": "node", "images": { "builder": "$(digest 1)", "reviewer": "$(digest 2)", "dispatcher": "$(digest 3)" } }],
  "projects": [{ "worktrees": "/home/demo/w/other", "checkout": "/home/demo/other", "repo": "example/other",
    "images": { "builder": "$(digest 4)" } }] }
END
for name in loop-warden loop-proxy; do
  args=/var/lib/$name/config.json
  [[ $name == loop-proxy ]] || args+=" --socket /run/loop-warden/sock --policies /var/lib/loop-warden/policies --audit /var/lib/loop-warden/audit.log"
  cat >"/etc/systemd/system/$name.service" <<END
[Service]
User=$name
UMask=0077
ExecStart=/usr/local/bin/$name --config $args
Restart=on-failure
$([[ $name == loop-proxy ]] && echo SupplementaryGroups=loop-warden || printf 'RuntimeDirectory=loop-warden\nRuntimeDirectoryMode=0750')
END
done
server=/opt/v3studio/versions/$(printf '%040d' 1)/apps/server/dist
install -D -m 0644 "$here/loop.mjs" "$server/bin.mjs"
ln -s "versions/$(printf '%040d' 1)" /opt/v3studio/current
cat >/etc/systemd/system/v3studio.service <<END
[Service]
User=studio
ExecStart=/usr/local/bin/node /opt/v3studio/current/apps/server/dist/bin.mjs 3774 /srv/loop $database
Restart=always
END
systemctl daemon-reload
systemctl start v3studio loop-warden loop-proxy
timeout 20 bash -c 'until curl -fs -o /dev/null http://127.0.0.1:3774/.well-known/t3/environment; do sleep 0.2; done'
echo '{"id":99,"app_id":1234,"suspended_at":null,"permissions":{"contents":"write"}}' >/srv/loop/installation.json

test_ "the setup installs it, with a sudo rule for this command alone"
"$loop/update/setup.sh" >"$out" 2>&1
sed -i -e 's#^REPO=.*#REPO=owner/studio#' -e 's#/home/OWNER#/home/studio#' -e 's#^BOX_USER=.*#BOX_USER=loop-agent#' /etc/v3studio-update.conf
"$loop/update/setup.sh" >"$out" 2>&1 || fail "the setup's second run"
! as_studio sudo -n true 2>/dev/null || fail "the user can run anything as root"
! as_studio sudo -n /bin/bash /usr/local/sbin/v3studio-project 2>/dev/null || fail "the user can name a shell"
! as_studio sudo -n BASH_ENV=/tmp/x v3studio-project list 2>/dev/null || fail "the user can set root's environment"
# The real one makes a disk, which loop/boxes/tests/home.sh tries.
cat >/usr/local/libexec/v3studio-project/home.sh <<'END'
if [[ $1 == --remove ]]; then rm -r "/var/lib/loop-homes/${2:?}"; else
  mkdir -p "/var/lib/loop-homes/$1" && { [[ -e /var/lib/loop-homes/$1/disk.img ]] || echo "$2" >"/var/lib/loop-homes/$1/disk.img"; }; fi
END
sed -i 's/^HOME_GIB=20$/HOME_GIB=1/' /usr/local/sbin/v3studio-project
for file in packages.sh image/packages/Containerfile image/packages/add-packages image/browser/pins; do
  cmp "$loop/boxes/$file" "/usr/local/libexec/v3studio-project/$file" || fail "the setup didn't install $file"
done
# The real one builds images, which loop/boxes/tests/packages.sh tries. This one fails or takes long when
# `next` says so, and notes who ran it and with what.
builds=/srv/loop/builds
install -d -o loop-agent "$builds"
cat >/usr/local/libexec/v3studio-project/packages.sh <<'END'
set -euo pipefail
cd /srv/loop/builds
touch images
case $1 in
  build)
    names=$(xargs)
    echo "$(id -un) build ${2: -1} $names" >>log
    case $(cat /srv/loop/next 2>/dev/null) in
      fail) echo "packages.sh: Ubuntu has no package called xvfb" >&2 && exit 1 ;;
      slow) sleep 60 ;;
    esac
    made=localhost/$3@sha256:$(sha256sum <<<"$2 $names" | cut -c 1-64)
    grep -qx "$made" images || echo "$made" >>images
    echo "$made"
    ;;
  file)
    rm -rf git && git init --quiet --bare git && git -C git index-pack --stdin >/dev/null 2>&1 && git -C git cat-file -e "$4" 2>/dev/null ||
      { echo "packages.sh: the project's folder on the server doesn't have the commit $4" >&2 && exit 1; }
    text=$(git -C git cat-file blob "$4:$6" | sha256sum)
    [[ $text == "$5  -" ]] && text=right
    echo "$(id -un) file ${2: -1} $4 $6 $text" >>log
    [[ $(cat /srv/loop/next 2>/dev/null) != fail ]] ||
      { echo "packages.sh: the image file couldn't be built: made up" >&2 && exit 1; }
    made=localhost/$3@sha256:$(sha256sum <<<"$2 $4 $5" | cut -c 1-64)
    grep -qx "$made" images || echo "$made" >>images
    echo "$made"
    ;;
  installed) echo git && [[ $2 != *4 ]] || echo tree ;;
  # The standard ones aren't built here.
  starts) [[ $2 != localhost/v3studio-project/* ]] || grep -qxF "$2" images ;;
  images) sed 's/$/ 1 GB/' images ;;
  remove) grep -vxF "$(printf '%s\n' "${@:2}")" images >left || true && mv left images ;;
  clean) echo clean >>log ;;
esac
END
printf '#!/bin/sh\ncat /srv/loop/boxes 2>/dev/null || true\n' >/usr/local/bin/podman
chmod +x /usr/local/bin/podman

test_ "it lists the workspaces and the site lists"
project list || fail "the list"
says '"name":"node","roles":\["builder","dispatcher","reviewer"\]'
says '"name":"default","opens":\["registry.npmjs.org","api.anthropic.com"\]'
says '"packages":{"snapshot":"20[0-9]*T[0-9]*Z"},"imageFiles":true'
! grep -qE 'sha256|/home|/var|phone' "$out" || fail "it said more than names"

# --- What it refuses ---

test_ "it takes nothing but a run"
ask 0
for bad in "" -x --inside ../run-1 "run-1;id" "run 1" run-1/x; do unchanged 2 usage add "$bad"; done
unchanged 2 usage
unchanged 2 usage add
unchanged 2 usage add run-1 run-2
unchanged 2 usage list --now
unchanged 2 usage --inside run-1
unchanged 2 usage --after now
unchanged 2 usage list run-1
# shellcheck disable=SC2016 # the text itself is what is refused
for bad in "" -x "a/b/c" "../x" 'a/$(id)' example; do unchanged 2 usage back "$bad"; done
for bad in "" -x ../run-1 "run-1;id"; do unchanged 2 usage build "$bad"; done
unchanged 2 usage images --all
unchanged 2 usage images --now
unchanged 2 usage build run-1 --now
unchanged 2 usage back --now
unchanged 2 usage packages 'node;id'
unchanged 1 "no such workspace" packages constructor

test_ "it does nothing without the owner's Yes to exactly this"
unchanged 1 "no such run" add run-2
ask 0 '{"choice":"No"}'
unchanged 1 "didn't say Yes" add run-1
ask 0 '{"answeredBySession":"laptop"}'
unchanged 1 "confirmed sessions" add run-1
ask 0 '{"asking":"asking-0"}'
unchanged 1 "asking it was given for" add run-1
ask 0 '{"data":{"body":"Set up example/engine"}}'
unchanged 1 "didn't show the owner exactly" add run-1

test_ "it ends with 3 for an App without access, and with 4 while an agent works"
ask 0
mv /srv/loop/installation.json /srv/loop/away
unchanged 3 'RESULT {"app":{.*"slug":"loop-app","installation":null,"lacks":\[\]},"home":null}' add run-1
mv /srv/loop/away /srv/loop/installation.json
sql "INSERT INTO workflow_runs VALUES ('r', 'A made-up ticket', 'running', NULL)"
sql "INSERT INTO workflow_steps VALUES ('r', 'build', 'agent', 'running')"
unchanged 4 'workflow step build of "A made-up ticket"' add run-1 --now
sql "UPDATE workflow_steps SET status = 'completed'"
exec 8>/var/lib/v3studio-update/lock
flock 8
unchanged 4 "another update is at work" add run-1
exec 8>&-

# --- The way back ---

before=$(kept)
dropin=/etc/systemd/system/loop-proxy.service.d/test.conf
mkdir -p "${dropin%/*}"
starts() {
  if [[ -n $1 ]]; then printf '[Service]\nExecStartPre=/bin/bash -c "! grep -q example/engine /var/lib/loop-proxy/config.json || %s"\n' "$1" >"$dropin"; else rm "$dropin"; fi
  systemctl daemon-reload
}
test_ "a service that doesn't start puts all back, home and rules too"
starts "exit 1"
! project add run-1 || fail "it went on with a stopped proxy"
says "Making the home"
says "loop-proxy didn't start"
says "The server's settings are as they were"
is_as_before "$before"

test_ "stopped midway, it puts all back"
starts "sleep 60"
as_studio sudo -n v3studio-project add run-1 >"$out" 2>&1 &
caller=$!
timeout 60 bash -c "until grep -qs example/engine ${settings[1]}; do sleep 0.1; done" || fail "it never got there"
systemctl kill --signal=KILL --kill-whom=main v3studio-project
! wait "$caller" || fail "it said all went well"
starts ""
is_as_before "$before"

test_ "settings a program refuses never come into force"
mv /var/lib/loop-proxy/credentials/model /var/lib/loop-proxy/credentials/away
unchanged 1 "the proxy refuses the new settings" add run-1
mv /var/lib/loop-proxy/credentials/away /var/lib/loop-proxy/credentials/model

test_ "rules it can't read stay"
as_warden() { runuser -u loop-warden -- "$@"; }
as_warden touch "$policy" && as_warden chmod 000 "$policy"
project add run-1 && fail "it took rules it can't read for none"
says "can't read $policy; nothing changed"
rm "$policy"

# While a made-up agent works, starts `add` in the background and returns once it waits.
add_while_busy() {
  sql "UPDATE workflow_steps SET status = 'running'"
  : >"$out"
  as_studio sudo -n v3studio-project add run-1 >"$out" 2>&1 &
  caller=$!
  timeout 60 bash -c "until grep -qs 'Waiting for' $out; do sleep 0.1; done" || fail "it doesn't wait"
}
test_ "a Yes that is gone after the wait doesn't count"
running=$(pids)
add_while_busy
ask 0 '{"choice":"No"}'
sql "UPDATE workflow_steps SET status = 'completed'"
! wait "$caller" || fail "it went on without a Yes"
says "didn't say Yes"
is_as_before "$before"
[[ $(pids) == "$running" ]] || fail "it restarted a service"
ask 0
test_ "rules of the project's name that someone writes during the wait stay"
add_while_busy
as_warden tee "$policy" <<<"// Mine" >/dev/null
sql "UPDATE workflow_steps SET status = 'completed'"
! wait "$caller" || fail "it wrote over them"
says "$policy was just changed by someone else"
[[ $(<"$policy") == "// Mine" ]] || fail "they are gone"
rm "$policy"
is_as_before "$before"

# --- The project ---

test_ "it waits for a quiet moment, then adds the project and changes nothing else"
cp --parents "${settings[@]}" /srv
add_while_busy
# What the App may do can change meanwhile, which takes nothing from the Yes.
echo '{"id":99,"app_id":1234,"suspended_at":null,"permissions":{"contents":"write","actions":"write"}}' >/srv/loop/installation.json
sql "UPDATE workflow_steps SET status = 'completed'"
wait "$caller" || fail "the project"
says 'RESULT {"app":{"id":1234,"slug":"loop-app","installation":99,"lacks":\["checks: read".*\]},"home":true}'
[[ $(stat -c '%U %a' "${settings[@]}" "$policy" | xargs) == "loop-warden 600 loop-proxy 600 root 644 loop-warden 600" ]] || fail "a file has another owner or mode"
[[ $(<"$image") == 1GiB ]] || fail "the dispatcher has no home"
[[ $(pids) != "$running" ]] || fail "the services run with the old settings"
systemctl is-active --quiet loop-warden loop-proxy || fail "a service is stopped"
[[ ! -e $state/journal ]] || fail "it left its journal"
node -e '
  const assert = require("node:assert/strict");
  const read = (path) => JSON.parse(require("node:fs").readFileSync(path, "utf8"));
  const [warden, proxy, box] = process.argv.slice(1).map((path) => [read("/srv" + path), read(path)]);
  const id = "5b1e7a10-0000-4000-8000-000000000001";
  assert.deepEqual(warden[1].gate.repos["example/engine"], { required_checks: ["Lint", "Test"] });
  assert.equal(warden[1].daily_floors[id], 20000000);
  delete warden[1].gate.repos["example/engine"];
  delete warden[1].daily_floors[id];
  assert.equal(proxy[1].projects["example/engine"], "default");
  delete proxy[1].projects["example/engine"];
  assert.equal(box[1].projects.pop().checkout, "/home/demo/engine");
  for (const [was, is] of [warden, proxy, box]) assert.deepEqual(is, was);' "${settings[@]}" || fail "the settings aren't those"

# The warden, asked as the box launcher would.
may() {
  node -e 'const socket = require("node:net").connect("/run/loop-warden/sock");
    const [action, type, id, repo] = process.argv.slice(1);
    socket.write(JSON.stringify({ op: "check", run: "r", principal: "a", action, resource: { type, id, ...(repo && { repo }) } }) + "\n");
    socket.once("data", (text) => { console.log(JSON.parse(text).decision); socket.end(); });' "$@"
}
test_ "the warden lets its agents push their branches, and not the base"
[[ $(may push Branch gen-1 example/engine) == allow ]] || fail "no agent can push"
[[ $(may push Branch main example/engine) == deny ]] || fail "an agent can push the base"
[[ $(may push Branch gen-1 example/other) == deny ]] || fail "it let agents into another repository"
[[ $(may credentials Repo example/engine) == allow ]] || fail "no agent gets a token"

test_ "run again, it finds all there and restarts nothing, and mounts the home that isn't"
running=$(pids) now=$(kept)
project add run-1 || fail "the second time"
says "Mounting the home of example/engine's dispatcher"
says "in its settings already"
[[ $(<"$image") == 1GiB ]] || fail "it made the home again"
says 'RESULT {'
[[ $(pids) == "$running" && $(kept) == "$now" ]] || fail "it did something"

test_ "it never changes a project that is there"
ask 1
! project add run-1 || fail "it took other settings"
says "only adds"
[[ $(pids) == "$running" && $(kept) == "$now" ]] || fail "it did something"

# --- After a power cut ---

# As a cut leaves it once the files are in place: all of them, or with one the owner has edited since.
power_cut() { printf 'project=engine\nrepo=example/engine\nat=example/engine\nchanged="warden policy proxy box home"\nplaced=1\nby=earlier\n' >"$state/journal"; }
work() {
  install -d "$state/work/new"
  cp "/srv${settings[0]}" "$state/work/warden" && cp "${settings[0]}" "$state/work/new/warden"
  cp "/srv${settings[1]}" "$state/work/proxy" && cp "${settings[1]}" "$state/work/new/proxy"
  cp "/srv${settings[2]}" "$state/work/box" && cp "${settings[2]}" "$state/work/new/box"
  cp "$policy" "$state/work/new/policy"
}
test_ "after a power cut it waits for agents, then puts all back but what someone changed since"
work
power_cut
echo >>"${settings[2]}"
sql "UPDATE workflow_steps SET status = 'running'"
status=0
project --recover || status=$?
[[ $status == 4 && $(pids) == "$running" && -e $state/journal ]] || fail "it didn't wait"
sql "UPDATE workflow_steps SET status = 'completed'"
project --recover || fail "the recovery"
says "was changed since by someone else"
for file in "${settings[@]:0:2}"; do cmp "$file" "/srv$file" || fail "not all is back"; done
grep -q example/engine "${settings[2]}" || fail "it undid what someone else changed"
[[ ! -e $policy && ! -e $image && ! -e $state/journal ]] || fail "it left a part of the project"
systemctl is-active --quiet loop-warden loop-proxy || fail "a service is stopped"
ask 0
project add run-1 || fail "it doesn't go on after a recovery"
project --recover || fail "nothing to recover"
says "Nothing is unfinished"

# --- A project's own workspace ---

saved=$state/workspaces.json
all() { kept; sha256sum "$saved" "$policy"; pids; }
# The images of a repository's builder, reviewer and dispatcher, by each one's last sign.
images_of() {
  node -e 'const box = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    console.log(Object.values(box.projects.find(({ repo }) => repo === process.argv[2]).images).join(" "));' "${settings[2]}" "$1"
}
# The command ends with $1 and says $2, and nothing of the server's is another.
no_change() {
  local ends=$1 why=$2 before status=0
  shift 2
  before=$(all)
  project "$@" || status=$?
  [[ $status == "$ends" ]] || fail "it ended with $status, not $ends"
  says "$why"
  [[ $(all) == "$before" && ! -e $state/journal ]] || fail "it changed something"
}
test_ "it names what a workspace has in all of its images"
project packages node || fail "the packages"
[[ $(<"$out") == git ]] || fail "these aren't its packages"

test_ "a workspace that can't be built changes nothing, and says why"
ask 2
echo fail >/srv/loop/next
no_change 1 "packages.sh: Ubuntu has no package called xvfb" build run-1
no_change 1 "couldn't be built; nothing changed" add run-1
ask 2 '{"choice":"No"}'
no_change 1 "didn't say Yes" build run-1
ask 2

test_ "one that is killed changes nothing, and a second one doesn't start while it runs"
echo slow >/srv/loop/next
: >"$builds/log"
before=$(all)
as_studio sudo -n v3studio-project build run-1 >"$out.first" 2>&1 &
caller=$!
timeout 60 bash -c "until grep -q build $builds/log; do sleep 0.1; done" || fail "it never began"
no_change 4 "another update is at work" build run-1
no_change 4 "another update is at work" images --remove
systemctl kill --signal=KILL v3studio-project
! wait "$caller" || fail "it said all went well"
[[ $(all) == "$before" ]] || fail "it changed something"
timeout 20 bash -c "until grep -qx clean $builds/log; do sleep 0.1; done" || fail "it didn't clean up"
timeout 20 bash -c 'while systemctl is-active --quiet v3studio-project; do sleep 0.1; done'
rm /srv/loop/next

test_ "it is built as the boxes' user while agents work, and put in once none does"
: >"$builds/log"
standard=$(images_of example/engine) other=$(images_of example/other)
echo "box made-up" >/srv/loop/boxes
# Nor does it need the App in the repository, which `add` asks for.
mv /srv/loop/installation.json /srv/loop/away
no_change 0 "is ready" build run-1
mv /srv/loop/away /srv/loop/installation.json
[[ $(grep build "$builds/log" | sort) == "$(printf 'loop-agent build %s g++ xvfb\n' 1 2 3)" ]] || fail "it built something else"
no_change 4 "would cut into these" add run-1 --now
rm /srv/loop/boxes
running=$(pids)
project add run-1 || fail "the switch"
first=$(images_of example/engine)
[[ $first != "$standard" && $first == *localhost/v3studio-project/example-engine-* ]] || fail "it has the old workspace"
[[ $(images_of example/other) == "$other" ]] || fail "it changed another project's"
[[ $(pids) == "$running" ]] || fail "it restarted a service"
no_change 0 "in its settings already" add run-1
project list
says '"repo":"example/engine","workspace":"node","packages":\["g++","xvfb"\]'

test_ "it goes back to the one before, and to this one again"
for now in "" --now; do
  ! as_studio sudo -n v3studio-project back example/engine $now >"$out" 2>&1 || fail "it goes back without a password"
  says "a password is required"
done
[[ $(images_of example/engine) == "$first" ]] || fail "it went back without a password"
project back Example/Engine || fail "the way back"
[[ $(images_of example/engine) == "$standard" ]] || fail "it has another one"
cp "${settings[2]}" "$state/before.box" && cp "$saved" "$state/before.saved"
project back example/engine || fail "the way back again"
[[ $(images_of example/engine) == "$first" ]] || fail "it has another one"
no_change 1 "no workspace from before" back example/other

test_ "after a power cut the images too wait for agents before they go back"
for one in box saved; do cp "$state/before.$one" "$state/work/$one"; done
cp "${settings[2]}" "$state/work/new/box" && cp "$saved" "$state/work/new/saved"
printf 'project=\nrepo=example/engine\nat=\nchanged="saved box "\nplaced=1\nby=earlier\n' >"$state/journal"
echo "box made-up" >/srv/loop/boxes
status=0
project --recover || status=$?
[[ $status == 4 && $(images_of example/engine) == "$first" && -e $state/journal ]] || fail "it didn't wait"
: >/srv/loop/boxes
project --recover || fail "the recovery"
[[ $(images_of example/engine) == "$standard" && ! -e $state/journal ]] || fail "the images aren't back"
project back example/engine || fail "the way back after it"
[[ $(images_of example/engine) == "$first" ]] || fail "it has another one"

test_ "it is built again when the standard one changed, and stays when that fails"
no_change 0 "is built on its standard one" rebuild
sed -i "s#$(digest 1)#$(digest 5)#" "${settings[2]}"
echo fail >/srv/loop/next
no_change 1 "those projects keep the one they have" rebuild
rm /srv/loop/next
echo "box made-up" >/srv/loop/boxes
no_change 4 "would cut into these" rebuild --now
as_studio sudo -n v3studio-project rebuild >"$out" 2>&1 &
caller=$!
timeout 60 bash -c "until grep -qs 'Waiting for' $out; do sleep 0.1; done" || fail "it doesn't wait"
rm /srv/loop/boxes
wait "$caller" || fail "the rebuild"
says "^example/engine$"
second=$(images_of example/engine)
[[ $second != "$first" && $(images_of example/other) == "$other" ]] || fail "it isn't on the new standard one"
no_change 0 "is built on its standard one" rebuild

test_ "without packages it has the standard one again, and images no project uses can be removed"
ask 3
project add run-1 || fail "the standard one"
[[ $(images_of example/engine) == *"$(digest 5)"* ]] || fail "it hasn't the standard one"
project images || fail "the list of images"
# Those of the workspace before this one can be gone back to.
for image in $second; do ! grep -qF "$image" "$out" || fail "it lists one to go back to"; done
gone=$(cut -d ' ' -f 1 "$out")
[[ -n $gone ]] || fail "it lists none"
project images --remove || fail "the removal"
for image in $gone; do ! grep -qxF "$image" "$builds/images" || fail "$image is still there"; done
for image in $second; do grep -qxF "$image" "$builds/images" || fail "it removed one to go back to"; done
no_change 0 "Every image built here is in use" images --remove

# --- A project's own image file ---

# The question for that file of a commit, answered with Yes. The shared card names a made-up commit.
sample=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).cards[5].change.image.commit' "$cards")
ask_file() {
  ask 5 "${2:-{\}}"
  sed -i "s/$sample/$1/g" /srv/loop/step.json
}
commit() {
  engine add --all && engine commit --quiet --message "$1" && engine rev-parse HEAD
}
built_from() { [[ $(grep file "$builds/log" | sort) == "$(printf "loop-agent file %s $1 loop/Containerfile right\n" "${@:2}")" ]] || fail "it built something else"; }
as_studio mkdir /home/demo/engine/loop
node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).cards[5].change.image.text)' "$cards" |
  as_studio tee /home/demo/engine/loop/Containerfile >/dev/null
agreed=$(commit First)

test_ "an image file that can't be built changes nothing, and so does one without a Yes"
ask_file "$agreed"
echo fail >/srv/loop/next
no_change 1 "packages.sh: the image file couldn't be built" build run-1
no_change 1 "couldn't be built; nothing changed" add run-1
rm /srv/loop/next
ask_file "$agreed" '{"choice":"No"}'
no_change 1 "didn't say Yes" build run-1
ask_file "$(printf '%040d' 7)"
no_change 1 "doesn't have the commit" build run-1

test_ "it is built from its commit as the boxes' user, for each role, and put in"
: >"$builds/log"
ask_file "$agreed"
no_change 0 "is ready" build run-1
built_from "$agreed" 2 3 5
standard=$(images_of example/engine)
project add run-1 || fail "the switch"
first=$(images_of example/engine)
[[ $first != "$standard" && $first == *localhost/v3studio-project/example-engine-* ]] || fail "it has the old workspace"
project list
says "\"packages\":\[\],\"image\":{\"path\":\"loop/Containerfile\",\"commit\":\"$agreed\"}"

test_ "a later commit is built only after a new Yes, and a new standard workspace gets the agreed one"
echo later | as_studio tee /home/demo/engine/README.md >/dev/null
later=$(commit Later)
no_change 0 "is built on its standard one" rebuild
no_change 0 "in its settings already" add run-1
: >"$builds/log"
sed -i "s#$(digest 5)#$(digest 6)#" "${settings[2]}"
project rebuild || fail "the rebuild"
built_from "$agreed" 2 3 6
: >"$builds/log"
ask_file "$later"
project add run-1 || fail "the new one"
built_from "$later" 2 3 6

test_ "it goes back to the one before, and to this one again"
second=$(images_of example/engine)
project back example/engine || fail "the way back"
[[ $(images_of example/engine) != "$second" ]] || fail "it has the same one"
project list
says "$agreed"
project back example/engine || fail "the way back again"
[[ $(images_of example/engine) == "$second" ]] || fail "it has another one"

echo "project.sh: passed"
