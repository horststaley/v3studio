#!/usr/bin/env bash
# The stand-in for a check's own command: does what $WORLD/does says, once it has noted its start.
set -u
commit=$2
if [ "$1" = skip ]; then
  [ ! -e "$WORLD/unsure" ] || exit 1
  echo "$commit" >> "$WORLD/judged"
  grep -qx "$commit" "$WORLD/needless" || exit 3
  exit 0
fi
out=$4
echo "$commit" >> "$WORLD/started"
echo "$5" >> "$WORLD/pulls"
trap 'echo stopped >> "$WORLD/stopped"; exit 143' TERM
echo "== results in $out, for $(id -un) on $(hostname) in $HOME"
case $(cat "$WORLD/does") in
  pass) cp -r "$WORLD/files/." "$out/"; echo 0 > "$out/status.txt" ;;
  fail) echo "a step failed" > "$out/results.txt"; echo 1 > "$out/status.txt"; exit 1 ;;
  cut) exit 1 ;;
  half) exit 0 ;;
  no-app) echo "Merge the main branch"; exit 3 ;;
  no-room) echo "No room"; exit 4 ;;
  hang) sleep 600 & wait ;;
esac
