#!/usr/bin/env bash
# Tries v3studio-root for real, with the loop's own warden, on the machine project.sh leaves: container.sh
# runs it after that. V3 Studio is a stand-in.
set -euo pipefail
if [[ ${UPDATE_TEST:-} != 1 || $EUID -ne 0 || ! -e /var/lib/v3studio-project ]]; then
  echo "root.sh: only for the container that container.sh starts, after project.sh" >&2
  exit 2
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
runs=/var/lib/v3studio-root/runs
ran=/srv/ran
out=/tmp/out

fail() {
  echo "FAIL: $*" >&2
  sed 's/^/  | /' "$out" >&2 || true
  for unit in v3studio-root v3studio-root-command loop-warden; do
    journalctl --unit "$unit" --no-pager --output cat | tail -n 10 | sed "s/^/  $unit: /" >&2 || true
  done
  exit 1
}
trap 'fail "line $LINENO"' ERR
test_() { echo "- $*"; }
as_studio() { sudo -u studio -H -- "$@"; }
root() { as_studio sudo -n v3studio-root "$@" >"$out" 2>&1; }
says() { grep -q -- "$1" "$out" || fail "it didn't say '$1'"; }
# The question of run $1, for the command $2, answered as $3 says.
ask() { node --no-warnings "$here/ask-root.mjs" "$@" >"/srv/loop/$1.json"; }
times() { if [[ -e $ran ]]; then wc -l <"$ran"; else echo 0; fi; }
until_() { timeout 60 bash -c "until $1; do sleep 0.1; done" || fail "it never came to: $1"; }
# The command ends with $1, says $2, and has run nothing.
nothing() {
  local ends=$1 why=$2 status=0
  shift 2
  root "$@" || status=$?
  [[ $status == "$ends" ]] || fail "it ended with $status, not $ends"
  says "$why"
  [[ $(times) == 0 && -z $(ls "$runs") ]] || fail "something ran, or was about to"
}
once='{"words":["bash","-c","echo x >>/srv/ran"]}'

node "$here/phone.mjs" phone other >/tmp/codes
{ read -r code && read -r other; } </tmp/codes

test_ "the setup installed it with a sudo rule for this command alone, and it runs nothing without a phone"
ask root-1 "$once"
nothing 1 "no phone is added here" run root-1
loop-warden phone add "$code" >"$out" 2>&1 || fail "the phone wasn't added"
! as_studio sudo -n /bin/true 2>/dev/null || fail "the user can run more than this"
! as_studio sudo -n BASH_ENV=/tmp/x v3studio-root run root-1 >"$out" 2>&1 || fail "the user can set root's environment"
says "not allowed to set"
[[ $(times) == 0 ]] || fail "it ran"

test_ "it takes nothing but a run"
for bad in "" -x --inside ../root-1 "root-1;id" "root 1" root-1/x; do nothing 2 usage run "$bad"; done
nothing 2 usage
nothing 2 usage run
nothing 2 usage run root-1 root-2
nothing 2 usage --inside root-1
nothing 2 usage --after now

test_ "it runs nothing without the owner's Yes to exactly this, in the last 15 minutes"
nothing 1 "no such run" run root-2
ask root-1 "$once" '{"status":"running"}'
nothing 1 "isn't answered" run root-1
ask root-1 "$once" '{"choice":"No"}'
nothing 1 "didn't say Yes" run root-1
ask root-1 "$once" '{"answeredBySession":"laptop"}'
nothing 1 "confirmed sessions" run root-1
ask root-1 "$once" '{"asking":"asking-0"}'
nothing 1 "asking it was given for" run root-1
ask root-1 "$once" '{"minutesAgo":16}'
nothing 1 "not given in the last 15 minutes" run root-1
# Whatever V3 Studio says, unless the owner's phone signed exactly this answer.
ask root-1 "$once" '{"signer":null}'
nothing 1 "isn't signed by the owner's phone" run root-1
ask root-1 "$once" '{"signer":"other"}'
nothing 1 "none of the owner's phones signed" run root-1
for signs in '{"run":"root-2"}' '{"asking":"asking-0"}' '{"question":"other"}' '{"choice":"No"}' \
  '{"server":"another-server"}' '{"body":"Another command."}'; do
  ask root-1 "$once" "{\"signs\":$signs}"
  nothing 1 "none of the owner's phones signed" run root-1
done
ask root-1 "$once" '{"signs":{"minutesAgo":61}}'
nothing 1 "more than an hour ago" run root-1
ask root-1 "$once" '{"then":{"words":["bash","-c","echo y >>/srv/ran"]}}'
nothing 1 "didn't show the owner exactly" run root-1
ask root-1 '{"words":["./a.sh"],"scripts":[{"name":"a.sh","text":"true"}]}' \
  '{"then":{"scripts":[{"name":"a.sh","text":"echo x >>/srv/ran"}]}}'
nothing 1 "didn't show the owner exactly" run root-1
ask root-1 '{"words":["bash","-c","echo x >>/srv/ran"],"machine":"another-server"}'
nothing 1 "names another server" run root-1
chmod g+w /etc/v3studio-update.conf
nothing 1 "only root can change; nothing ran" run root-1
chmod g-w /etc/v3studio-update.conf

test_ "it runs the card's words and scripts to the byte, as root, with a clean environment and no input"
cat >/tmp/show.sh <<'END'
#!/bin/bash
echo x >>/srv/ran
printf '<%s>' "$@"
echo
echo "$(id -u) $PWD input:$(cat)"
/usr/bin/env -u PWD -u SHLVL -u _ | sort
stat -c '%U %a' . show.sh
END
# shellcheck disable=SC2016 # Nothing may expand these: that is what it tries.
command=$(node -e 'console.log(JSON.stringify({
  words: ["./show.sh", "a b", "$HOME", "${HOME}", "%n", "it\x27s", "", "*", "\\t", "--", "a=b"],
  scripts: [{ name: "show.sh", text: require("node:fs").readFileSync("/tmp/show.sh", "utf8") }] }))')
ask root-1 "$command"
as_studio env BASH_ENV=/tmp/x ODD=1 sudo -n v3studio-root run root-1 >"$out" 2>&1 || fail "the command"
says "^RESULT success 0$"
sed '1,/^OUTPUT$/d' "$out" >/tmp/printed
diff /tmp/printed - <<END || fail "it ran something else"
<a b><\$HOME><\${HOME}><%n><it's><><*><\\t><--><a=b>
0 $runs/root-1/files input:
HOME=/root
LC_ALL=C.UTF-8
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
root 700
root 700
END
cmp /tmp/show.sh "$runs/root-1/files/show.sh" || fail "the script isn't the card's"

test_ "a used Yes starts nothing more, and says how it went"
root run root-1 || fail "the second time"
says "^RESULT success 0$"
says "<a b>"
[[ $(times) == 1 ]] || fail "it ran twice"

test_ "only root can read the whole log, or write what runs"
[[ -z $(find /var/lib/v3studio-root \( ! -user root -o -type d -perm /077 \) -print) ]] || fail "someone else gets there"
! as_studio cat "$runs/root-1/output" 2>/dev/null || fail "the user reads the whole log"

test_ "a failure is told as one, with the last it printed and no more"
ask root-3 '{"words":["bash","-c","seq 1 5000; printf \"\\\\033\"; exit 3"]}'
root run root-3 || fail "the failed command"
says "^RESULT exit-code 3$"
says "^LOG $runs/root-3/output$"
says "^5000$"
says "^?"
! grep -q '^1$' "$out" || fail "it gave back all of it"
(($(sed '1,/^OUTPUT$/d' "$out" | wc -c) <= 4001)) || fail "it gave back too much"
grep -q '^1$' "$runs/root-3/output" || fail "the log isn't whole"
# shellcheck disable=SC2016 # The command's shell expands it.
ask root-8 '{"words":["bash","-c","kill $$"]}'
root run root-8 || fail "the command a signal ended"
says "^RESULT success TERM$"

test_ "the time limit ends all of its processes, also one that ignores it"
ask root-4 '{"words":["./stay.sh"],"minutes":1,"scripts":[{"name":"stay.sh",
  "text":"#!/bin/bash\nsetsid bash -c \"trap : TERM; echo \\$\\$ >/srv/stays; while :; do sleep 1; done\" &\ntrap : TERM\nwhile :; do sleep 1; done"}]}'
root run root-4 || fail "the stopped command"
says "^RESULT timeout"
[[ -s /srv/stays && ! -e /proc/$(</srv/stays) ]] || fail "a process outlived the limit"

rm "$ran"
slow='{"words":["bash","-c","echo x >>/srv/ran; until [ -e /srv/go ]; do sleep 0.1; done; echo went"]}'
test_ "it goes on without its caller and without the unit that watches it, and is never started again"
ask root-5 "$slow"
# Killed with all it started, as V3 Studio's server is.
systemd-run --quiet --collect --unit=caller --uid=studio sudo -n v3studio-root run root-5
until_ "[[ -e $ran ]]"
systemctl kill --signal=KILL caller
until_ "[[ \$(systemctl show --property LoadState --value caller) == not-found ]]"
systemctl is-active --quiet v3studio-root || fail "it ended with its caller"
ask root-6 "$once"
status=0
root run root-6 || status=$?
[[ $status == 4 ]] || fail "two ran at once"
says "^RESULT busy$"
status=0
root run root-5 || status=$?
[[ $status == 4 ]] || fail "it didn't say that it goes on"
says "^RESULT going$"
root run root-1 || fail "it forgot one that ended before"
says "^RESULT success 0$"
says "<a b>"
systemctl kill --signal=KILL v3studio-root
until_ "[[ \$(systemctl show --property LoadState --value v3studio-root) == not-found ]]"
status=0
root run root-5 || status=$?
[[ $status == 4 ]] || fail "it forgot its command"
says "^RESULT going$"
status=0
root run root-6 || status=$?
[[ $status == 4 && ! -e $runs/root-6 ]] || fail "it started a second beside it"
touch /srv/go
until_ "[[ -s $runs/root-5/ended ]]"
root run root-5 || fail "after its end"
says "^RESULT success 0$"
says "^went$"
[[ $(times) == 1 ]] || fail "it ran twice"

test_ "after a crash with the start noted it runs nothing, and says that it isn't known"
ask root-7 "$once"
install -d -m 0700 "$runs/root-7" "$runs/root-7/files"
: >"$runs/root-7/output"
: >"$runs/root-7/started"
root run root-7 || fail "after the crash"
says "^RESULT unknown$"
says "^LOG $runs/root-7/output$"
[[ $(times) == 1 ]] || fail "it started it"

test_ "after a crash before that it starts once, with nothing left from before"
rm "$runs/root-7/started"
echo odd >"$runs/root-7/files/odd"
root run root-7 || fail "after the earlier crash"
says "^RESULT success 0$"
root run root-7 || fail "the time after"
[[ $(times) == 2 && ! -e $runs/root-7/files/odd ]] || fail "it didn't run just once"

test_ "a phone that was removed signs nothing more"
loop-warden phone add "$other" >"$out" 2>&1 || fail "the other phone wasn't added"
loop-warden phone remove "$code" >"$out" 2>&1 || fail "the phone wasn't removed"
ask root-9 "$once"
status=0
root run root-9 || status=$?
[[ $status == 1 && $(times) == 2 && ! -e $runs/root-9 ]] || fail "it ran"
says "none of the owner's phones signed"
ask root-9 "$once" '{"signer":"other"}'
root run root-9 || fail "the other phone's Yes"
says "^RESULT success 0$"
[[ $(times) == 3 ]] || fail "it didn't run just once"

echo "root.sh: passed"
