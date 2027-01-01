#!/usr/bin/env bash
# Tries ../setup.sh, the unit and the store for real: users, systemd, a sealed key, the real warden, and
# a stand-in for V3 Studio's server. It changes the machine, so only CI's throwaway one runs it, as root.
#
#   sudo LOOP_VAULT_CI=1 ./setup.sh WARDEN      (WARDEN is a built loop-warden)
set -euo pipefail
if [[ ${LOOP_VAULT_CI:-} != 1 || $EUID -ne 0 || -e /var/lib/loop-vault || -e /var/lib/loop-warden ]]; then
  echo "setup.sh (test): only for CI, as root, on a machine with no store and no warden" >&2
  exit 2
fi
warden=$(realpath -e "${1:?the warden\'s program}")
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
setup=$here/../setup.sh
store=/var/lib/loop-vault/logins.age
key=/etc/loop-vault/server-key.cred
unseen=/etc/loop-vault/server-key.unseen.cred
uses=/var/lib/loop-vault/uses.json
work=$(mktemp -d)
# What the stand-in for V3 Studio reads, as a user of its own.
shown=$(mktemp -d)
began=$(date +%s)
studio=
cleanup() {
  [[ -z $studio ]] || kill "$studio" 2>/dev/null || true
  rm -rf "${work:?}" "${shown:?}"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  journalctl --unit loop-vault --unit loop-warden --since "@$began" --no-pager --output cat | tail -n 20 | sed 's/^/  | /' >&2
  exit 1
}
trap 'fail "line $LINENO"' ERR
test_() { echo "- $*"; }

# Made up. No line of a log may hold one.
password='tulip-Bucket-90210'
setup_key=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ

# A change's number says who made it, to the stand-in below: `a…` the owner's phone, `b…` a session
# the owner hasn't confirmed, `c…` an agent's. Any other the server doesn't know.
change() { printf '%s%063d' "$1" "$2"; }

# Sends one line to the store's socket as a user, and prints its reply.
ask() {
  runuser -u "$1" -- python3 -I -c '
import socket, sys
s = socket.socket(socket.AF_UNIX); s.settimeout(30); s.connect("/run/loop-vault/sock")
s.sendall(sys.stdin.buffer.read()); s.shutdown(socket.SHUT_WR)
print(s.makefile().read(), end="")' <<<"$2"
}
login() { printf '{"name":"%s","sites":["garden.example"],"user_name":"sam","password":"%s","setup_key":"%s"}' "$1" "$password" "$setup_key"; }
add() { ask studio "{\"op\":\"add\",\"change\":\"$1\",\"login\":$(login "$2")}"; }
# A use's number says which run it is on, to the stand-in: `a…` one whose Yes the owner's phone signed,
# `b…` one signed by another key, `c…` one with a No. Any other V3 Studio doesn't ask for.
use() { ask "${4:-studio}" "{\"op\":\"use\",\"use\":\"$(change "$1" 1)\",\"run\":\"$2\",\"login\":1,\"site\":\"$3\",\"thread\":\"$thread\",\"target\":{\"tab\":\"tab-1\"}}"; }
names() { ask studio '{"op":"list"}' | python3 -I -c 'import json, sys; print(*[f"{x["id"]}:{x["name"]}" for x in json.load(sys.stdin)["logins"]])'; }
answers() {
  for _ in $(seq 50); do
    [[ -S /run/loop-vault/sock ]] && names >/dev/null 2>&1 && return
    sleep 0.2
  done
  fail "the store doesn't answer"
}
# Runs a command in a terminal of its own, types $1 there, and prints what it showed.
in_terminal() {
  local typed=$1
  shift
  printf '%s' "$typed" | script --quiet --return --command "$(printf '%q ' "$@")" /dev/null | tr -d '\r'
}

useradd --system --user-group --no-create-home --shell /usr/sbin/nologin loop-warden
useradd --create-home --shell /bin/bash studio
useradd --create-home --shell /bin/bash loop-agent
usermod --append --groups loop-warden studio
install -d -m 0700 -o loop-warden -g loop-warden /var/lib/loop-warden /var/lib/loop-warden/policies
private() { install -m 0600 -o loop-warden -g loop-warden /dev/stdin "/var/lib/loop-warden/$1"; }
echo studio-read-token-0123 | private studio-token
private policies/base.cedar <<<'permit (principal, action == Loop::Action::"comment", resource in Loop::Repo::"example/other");'
openssl genrsa -traditional 2048 2>/dev/null | private app.pem
private config.json <<END
{ "callers": [$(id -u studio)],
  "github": { "api": "http://127.0.0.1:3799/api/v3", "client_id": "42", "installations": { "example": 99 },
    "private_key": "/var/lib/loop-warden/app.pem" },
  "studio": { "url": "http://127.0.0.1:3799", "token": "/var/lib/loop-warden/studio-token" },
  "gate": { "confirmed_sessions": ["phone"], "reviewers": 2,
    "repos": { "example/other": { "required_checks": ["Check"] } } } }
END
cp "$here/../../warden/tests/login-cards.json" "$shown"
thread=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["use"]["thread"])' "$shown/login-cards.json")
# Made up here, for this run alone.
for one in phone other; do
  openssl ecparam -name prime256v1 -genkey -noout -out "$shown/$one.pem"
done
chmod -R a+rX "$shown"
point=$(openssl ec -in "$shown/phone.pem" -pubout -outform DER 2>/dev/null | tail -c 65 | od -An -v -tx1 | tr -d ' \n')
private phones.json <<<"{\"phones\":[{\"key\":\"$point\",\"name\":\"phone\"}]}"
install -m 0755 "$warden" /usr/local/bin/loop-warden
install -m 0644 "$here/../../warden/loop-warden.service" /etc/systemd/system/
runuser -u nobody -- python3 -I - 3799 "$shown" <"$here/studio.py" &
studio=$!
systemctl daemon-reload
systemctl start loop-warden

test_ "without a terminal the setup makes no store, as nobody would see the recovery key"
! setsid --wait "$setup" studio </dev/null >"$work/out" 2>&1 || fail "it went on without a terminal"
grep -q 'run it in a terminal' "$work/out" || fail "it stopped for another reason"
[[ ! -e $store && ! -e $key ]] || fail "it made something"

test_ "a power cut can't leave a store beside an older key or sign"
# No power cut can be made here. The order of the commands stands in for one: the new key and its folder are on
# the disk right before the store is written, and again once the key has its last name.
for how in "" "--restore $0"; do
  # shellcheck disable=SC2086
  "$setup" --dry-run $how studio >"$work/out" 2>/dev/null
  new=$(sed -n "s#^+ mv -f \(.*\) $key\$#\1#p" "$work/out")
  [[ $new && $(grep -B 1 '^+ systemd-run' "$work/out" | head -n 1) == "+ sync $new ${key%/*}" ]] || fail "before the store, with ${how:-no file}"
  [[ $(grep -A 1 "^+ mv -f $new" "$work/out" | tail -n 1) == "+ sync $key ${key%/*}" ]] || fail "at the end, with ${how:-no file}"
done

test_ "after a setup that was cut short before it showed the recovery key, the next one says so and what to do"
# The setup shows the key with its first `cat`. This one kills the setup instead: it stands in for a
# terminal that is closed, or a power cut, at that moment.
install -D -m 0755 /dev/stdin "$work/bin/cat" <<<$'#!/bin/sh\nkill -KILL "$PPID"'
! in_terminal '' env PATH="$work/bin:$PATH" "$setup" studio >"$work/out" || fail "it wasn't cut short"
[[ -e $store && -e $unseen && ! -e $key ]] || fail "it wasn't cut short between the store and the key"
# No power cut can be made here. This `sync` stands in for one: it notes the names that one would leave.
install -D -m 0755 /dev/stdin "$work/noting/sync" <<<$'#!/bin/sh\nls '"${key%/*} >$work/synced"$'\nexec /bin/sync "$@"'
! in_terminal "$(/usr/local/bin/loop-vault key)"$'\n' env PATH="$work/noting:$PATH" "$setup" --restore "$store" studio >"$work/out" || fail "it took a wrong key"
[[ -e $unseen ]] || fail "a refused restore lost the sign of a store that was never started"
[[ $(ls "${key%/*}") == "$(<"$work/synced")" ]] || fail "after a refused restore, a power cut would lose that sign"
before=$(sha256sum "$store" "$unseen")
! in_terminal '' "$setup" studio >"$work/out" || fail "it went on with a store whose recovery key no one saw"
grep -q 'may never have shown the recovery key' "$work/out" || fail "it stopped for another reason"
[[ $(sha256sum "$store" "$unseen") == "$before" ]] || fail "it changed something"
! systemctl is-active --quiet loop-vault || fail "it started the store"
bash -c "$(grep -o 'sudo mv .*' "$work/out")" || fail "the step it gives"

test_ "the setup shows the recovery key once and starts the store"
in_terminal '' "$setup" studio >"$work/out" || fail "the setup"
[[ $(grep -c 'AGE-SECRET-KEY' "$work/out") == 1 ]] || fail "it didn't show the key once"
[[ -e $key && ! -e $unseen ]] || fail "the sealed key's name after it was shown"
recovery=$(grep -o 'AGE-SECRET-KEY-PQ-1[A-Z0-9]*' "$work/out") || fail "it showed no recovery key"
answers
before=$(sha256sum "$store" "$key")
in_terminal '' "$setup" studio >"$work/out" || fail "the setup's second run"
! grep -q 'AGE-SECRET-KEY' "$work/out" || fail "it showed a key again"
[[ $(sha256sum "$store" "$key") == "$before" ]] || fail "the second run changed the store or its key"
answers

test_ "no other user reads the file, its key or the program's memory"
pid=$(systemctl show --property MainPID --value loop-vault)
[[ $(ps -o user:32= -p "$pid") == loop-vault ]] || fail "it runs as another user"
[[ $(stat -c '%U %a' "$store") == "loop-vault 600" ]] || fail "the file's owner or mode"
[[ $(stat -c '%U %a' "$key") == root\ ?00 ]] || fail "the key's owner or mode"
for user in studio loop-agent loop-warden nobody; do
  for path in "$store" "$key" /run/loop-vault-setup.lock /run/credentials/loop-vault.service/server-key "/proc/$pid/mem" "/proc/$pid/environ"; do
    ! runuser -u "$user" -- head -c 1 "$path" >/dev/null 2>&1 || fail "$user reads $path"
  done
  ! runuser -u "$user" -- ls /var/lib/loop-vault >/dev/null 2>&1 || fail "$user lists the store's folder"
done
for user in loop-agent nobody; do
  ! ask "$user" '{"op":"list"}' >/dev/null 2>&1 || fail "$user reaches the store"
done

test_ "a change counts from the owner's confirmed session alone"
[[ $(add "$(change a 1)" "Garden shop") == '{"ok":true,"id":1}' ]] || fail "the owner's own change"
[[ $(names) == "1:Garden shop" ]] || fail "the list after it"
for who in b c d; do
  for request in \
    "{\"op\":\"add\",\"change\":\"$(change $who 2)\",\"login\":$(login Other)}" \
    "{\"op\":\"change\",\"change\":\"$(change $who 3)\",\"id\":1,\"login\":{\"name\":\"Other\"}}" \
    "{\"op\":\"delete\",\"change\":\"$(change $who 4)\",\"id\":1}"; do
    reply=$(ask studio "$request")
    [[ $reply == '{"ok":false,'* ]] || fail "it took a change of session $who"
    [[ $reply != *"$password"* && $reply != *"$setup_key"* ]] || fail "a refusal holds a value"
  done
done
systemctl stop loop-warden
[[ $(add "$(change a 5)" Other) == *'"code":"unchecked"'* ]] || fail "it took a change with no warden to ask"
systemctl start loop-warden
[[ $(names) == "1:Garden shop" ]] || fail "a refused change changed the list"

test_ "a login goes out for a Yes that the owner's phone signed, and for nothing else"
for asked in "b forged" "c said-no" "d signed" "a forged"; do
  read -r number run <<<"$asked"
  reply=$(use "$number" "$run" garden.example)
  [[ $reply == *'"code":"no_yes"'* ]] || fail "use $asked: not refused as it should be"
done
[[ $(use a signed other.example) == *'"code":"other_use"'* ]] || fail "it took the Yes for another site"
[[ ! -e $uses ]] || fail "a refused use left a Yes"
! use a signed garden.example loop-agent >/dev/null 2>&1 || fail "an agent in a box reaches the store"
given=$(use a signed garden.example)
[[ $given == '{"ok":true,"user_name":"sam","password":"'"$password"'","code":"'??????'","until":'* ]] || fail "the use the owner said Yes to"
[[ $(stat -c '%U %a' "$uses") == "loop-vault 600" ]] || fail "the Yeses' owner or mode"
for user in studio loop-agent loop-warden nobody; do
  ! runuser -u "$user" -- head -c 1 "$uses" >/dev/null 2>&1 || fail "$user reads the Yeses"
done

test_ "a kill loses nothing"
kill -KILL "$(systemctl show --property MainPID --value loop-vault)"
sleep 3
answers
[[ $(names) == "1:Garden shop" ]] || fail "the list after a kill"
again=$(use a signed garden.example)
[[ ${again##*,} == "${given##*,}" ]] || fail "a kill moved the end of a Yes"
[[ $(ask studio '{"op":"end"}') == '{"ok":true}' ]] || fail "the end of every Yes"
[[ $(use a signed garden.example) == *'"code":"ended"'* ]] || fail "an ended Yes gave a login out"

test_ "a downloaded file goes back with the recovery key, and with a wrong one nothing changes"
ask studio '{"op":"file"}' | python3 -I -c 'import json, sys; print(json.load(sys.stdin)["file"], end="")' >"$work/logins.age"
grep -q '^-----BEGIN AGE ENCRYPTED FILE-----$' "$work/logins.age" || fail "the downloaded file"
[[ $(ask studio "{\"op\":\"delete\",\"change\":\"$(change a 6)\",\"id\":1}") == '{"ok":true}' ]] || fail "the delete"
[[ $(add "$(change a 7)" "Weather key") == '{"ok":true,"id":2}' ]] || fail "the second login"
before=$(sha256sum "$store" "$key")
wrong=$(/usr/local/bin/loop-vault key)
for typed in "$wrong" "" "${recovery%?}"; do
  # systemd counts five starts in ten seconds as a service that keeps failing. No one types this fast.
  systemctl reset-failed loop-vault
  ! in_terminal "$typed"$'\n' "$setup" --restore "$work/logins.age" studio >"$work/out" || fail "it took a wrong key"
  [[ $(sha256sum "$store" "$key") == "$before" ]] || fail "a wrong key changed the store or its key"
  answers
done
systemctl reset-failed loop-vault
in_terminal "$recovery"$'\n' "$setup" --restore "$work/logins.age" studio >"$work/out" || fail "the restore"
answers
[[ $(names) == "1:Garden shop" ]] || fail "the list after the restore"

test_ "a setup that starts while another is going changes nothing"
mkfifo "$work/typed"
script --quiet --return --command "$(printf '%q ' "$setup" --restore "$work/logins.age" studio)" /dev/null \
  <"$work/typed" >"$work/first" &
first=$!
exec 8>"$work/typed"
for _ in $(seq 50); do
  ! grep -q 'Its recovery key' "$work/first" || break
  sleep 0.2
done
grep -q 'Its recovery key' "$work/first" || fail "the first setup doesn't ask for the key"
before=$(sha256sum "$store" "$key")
! in_terminal '' "$setup" studio >"$work/out" || fail "two setups went on at once"
grep -q 'another run of this setup is still going' "$work/out" || fail "it stopped for another reason"
[[ $(sha256sum "$store" "$key") == "$before" ]] || fail "the second setup changed the store or its key"
systemctl reset-failed loop-vault
printf '%s\n' "$recovery" >&8
exec 8>&-
wait "$first" || fail "the first setup"
answers
[[ $(names) == "1:Garden shop" ]] || fail "the list after it"

test_ "on a new machine, too: another sealed key, and no store"
systemctl reset-failed loop-vault
systemctl stop loop-vault
rm "$key"
! in_terminal '' "$setup" studio >"$work/out" || fail "it went on with a store and no key"
grep -q -- '--restore' "$work/out" || fail "it didn't name the way back"
rm "$store"
# As after a setup that was cut short, and with a key of another machine's. This `mv` kills the restore once
# the file is back, before its key is.
touch "$unseen"
echo another >"$key"
install -m 0755 /dev/stdin "$work/bin/mv" <<<$'#!/bin/sh\ncase "$*" in *.cred.new\\ *) kill -KILL "$PPID" ;; *) exec /bin/mv "$@" ;; esac'
rm "$work/bin/cat"
! in_terminal "$recovery"$'\n' env PATH="$work/bin:$PATH" "$setup" --restore "$work/logins.age" studio >"$work/out" || fail "the restore wasn't cut short"
[[ -e $store && ! -e $key ]] || fail "the restore wasn't cut short between the store and the key"
! in_terminal '' "$setup" studio >"$work/out" || fail "it went on without the store's key"
! grep -q 'no login is in it' "$work/out" || fail "it takes the restored store for an empty one"
! in_terminal "$wrong"$'\n' "$setup" --restore "$store" studio >"$work/out" || fail "it took a wrong key"
grep -q 'The store is as it was.*check that you typed all of it' "$work/out" || fail "it didn't say what to do about a wrong key"
! in_terminal '' "$setup" studio >"$work/out" || fail "it went on without the store's key"
grep -q -- "--restore $store" "$work/out" || fail "it didn't name the way back"
in_terminal "$recovery"$'\n' "$setup" --restore "$store" studio >"$work/out" || fail "the restore on a new machine"
answers
[[ $(names) == "1:Garden shop" ]] || fail "the list on a new machine"
[[ $(add "$(change a 8)" "Weather key") == '{"ok":true,"id":2}' ]] || fail "a change on a new machine"

test_ "no log holds a value or a key"
journalctl --since "@$began" --no-pager --output json >"$work/journal"
grep -q 'Garden shop' "$work/journal" || fail "the log doesn't name the change"
for value in "$password" "$setup_key" "$recovery" "$wrong"; do
  ! grep -rqF -- "$value" "$work/journal" /var/lib/loop-warden /var/lib/loop-vault /etc/loop-vault /var/log 2>/dev/null ||
    fail "a log or a file holds a value"
done
echo "all of it passed"
