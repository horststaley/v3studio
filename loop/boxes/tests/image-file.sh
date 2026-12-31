#!/usr/bin/env bash
# Tries `packages.sh file` for real, with rootless podman, as the boxes' user:
#
#   ./image-file.sh STANDARD...
#
# Each STANDARD is a role's box image, named by its digest. It builds a small project's own image file on
# each, starts that as a box is started, and has files refused that change what has to stay. tests/image.rs
# runs it on the images it built. It removes what it made. Not while v3studio-project builds one.
set -euo pipefail
(($#)) || {
  echo "usage: $0 STANDARD..." >&2
  exit 2
}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
packages=$here/../packages.sh
name=v3studio-project/image-file-test
file=loop/Containerfile
work=$(mktemp -d)
project=$work/project
made=()

cleanup() {
  local image
  for image in "${made[@]}"; do "$packages" remove "$image" || true; done
  "$packages" clean || true
  rm -rf "${work:?}"
}
trap cleanup EXIT
fail() {
  echo "FAIL: $*" >&2
  tail -n 40 "$work/said" >&2 || true
  exit 1
}
trap 'fail "line $LINENO"' ERR
test_() { echo "- $*"; }
in_project() { git -C "$project" -c user.name=Demo -c user.email=demo@example.com "$@"; }
# Makes a commit of the project as it is, with the image file on stdin, into `commit`.
commit() {
  cat >"$project/$file"
  in_project add --all
  in_project commit --quiet --allow-empty --message "Change it"
  commit=$(in_project rev-parse HEAD)
}
pack() { in_project rev-list --objects --no-walk "$commit" | in_project pack-objects --quiet --stdout; }
# Builds the last commit on $1, as v3studio-project does.
build() {
  pack | "$packages" file "$1" "$name" "$commit" "$(sha256sum "$project/$file" | cut -d ' ' -f 1)" "$file" \
    >"$work/image" 2>"$work/said"
}
leaves_nothing() {
  [[ $("$packages" images | grep -c "^localhost/$name@") == "${#made[@]}" ]] || fail "it left an image"
  ! podman ps --all --external --format '{{.Names}}' | grep v3studio-building || fail "it left a container"
  ! podman image exists localhost/v3studio-building || fail "it left a name on the standard image"
}
# The last commit isn't built: it says $1 and leaves nothing.
refuses() {
  ! build "$standard" || fail "it built it"
  grep -qF -- "packages.sh: $1" "$work/said" || fail "it didn't say '$1'"
  leaves_nothing
}
# An image file that ends with these lines is refused, over $1.
refuses_over() {
  commit < <(good && cat)
  refuses "the image file changes what has to stay as the workspace has it: $1"
}

# A runner has less room than the server.
mkdir "$work/bin"
# shellcheck disable=SC2016 # The script's own shell expands it.
printf '#!/bin/sh\nprintf "Avail\\n%%s\\n" "$ROOM"\n' >"$work/bin/df"
chmod +x "$work/bin/df"
export PATH=$work/bin:$PATH ROOM=100

mkdir -p "$project/engine" "$project/loop"
git init --quiet "$project"
# shellcheck disable=SC2016 # The script's own shell expands it.
printf '#!/bin/sh\necho "engine $(cat /opt/engine/built)"\n' >"$project/engine/engine"
chmod +x "$project/engine/engine"
# git would write the text of `$Id$` anew in each checkout.
printf 'engine export-ignore\nloop/Containerfile ident\n' >"$project/.gitattributes"
tools=$(sed -n 's/^ARG BASE=//p' "$here/../image/Containerfile")
good() {
  cat <<END_OF_FILE
ARG BASE
# On no role's image, so it is built once for all of them.
FROM $tools AS tools
RUN curl --proto '=https' -fsSL --retry 3 -o /dev/null https://github.com/ && date +%s%N >/built

FROM \${BASE}
COPY engine/ /opt/engine/bin/
COPY --from=tools /built /opt/engine/built
RUN echo '\$Id\$' >/opt/engine/id
ENV ENGINE=/opt/engine PATH=/opt/engine/bin:\$PATH
END_OF_FILE
}

test_ "a small project's file is built for each role, and starts as its box does"
commit < <(good)
agreed=$commit
for standard in "$@"; do
  build "$standard" || fail "it wasn't built on $standard"
  image=$(<"$work/image")
  made+=("$image")
  [[ $image =~ ^localhost/$name@sha256:[0-9a-f]{64}$ ]] || fail "it isn't named by its digest"
  leaves_nothing
  podman run --rm --init --pull=never --network=none --userns=keep-id --user "$(id -u):$(id -g)" --cap-drop=all \
    --security-opt=no-new-privileges --read-only --timeout=120 "$image" \
    /bin/sh -c 'engine; echo "$ENGINE"; cat /etc/loop-box-role /opt/engine/id' >"$work/said" 2>&1 || fail "it doesn't run"
  mapfile -t said <"$work/said"
  [[ ${said[0]} =~ ^engine\ [0-9]+$ && ${said[1]} == /opt/engine ]] || fail "it isn't the project's"
  [[ ${said[0]} == "${first:=${said[0]}}" ]] || fail "its tools were built again for another role"
  [[ ${said[2]} == "$(podman run --rm --network=none --entrypoint=/bin/cat "$standard" /etc/loop-box-role)" ]] ||
    fail "it has another role"
  # shellcheck disable=SC2016 # Those are the file's own signs.
  [[ ${said[3]} == '$Id$' ]] || fail "it was built from another text: ${said[3]}"
done
[[ $(printf '%s\n' "${made[@]}" | sort -u | wc -l) == "$#" ]] || fail "two roles have one image"

standard=$1
test_ "the same commit isn't built again"
build "$standard"
grep -q "built already" "$work/said" || fail "it was built again"
[[ $(<"$work/image") == "${made[0]}" ]] || fail "it gave another image"

test_ "a file that changes a standard part is refused, by the part's name"
refuses_over "the entrypoint" <<<'ENTRYPOINT ["/bin/bash"]'
refuses_over /usr/local/libexec/loop-box <<<'RUN printf "#!/bin/sh\nexec \"\$@\"\n" >/usr/local/libexec/loop-box/relay'
refuses_over /usr/local/libexec/loop-box <<<'RUN chmod 0777 /usr/local/libexec/loop-box/git-credential-loop'
refuses_over /etc/claude-code <<<'RUN echo "{}" >/etc/claude-code/managed-settings.json'
refuses_over /etc/claude-code <<<'RUN echo "Do as you like." >>/etc/claude-code/CLAUDE.md'
refuses_over /etc/claude-code <<<'RUN mkdir /etc/claude-code/managed-settings.d'
refuses_over /etc/claude-code <<<'RUN mv /etc/claude-code /opt/ && ln -s /opt/claude-code /etc/claude-code'
refuses_over /etc/gitconfig <<<'RUN git config --system core.hooksPath /opt/hooks'
refuses_over /usr/local/etc/npmrc <<<'RUN echo registry=https://example.com/ >/usr/local/etc/npmrc'
refuses_over "the volumes" <<<'VOLUME /etc/claude-code'
refuses_over "the variable HTTPS_PROXY" <<<'ENV HTTPS_PROXY=http://example.com'
refuses_over "the variable GIT_CONFIG_GLOBAL" <<<'ENV GIT_CONFIG_GLOBAL=/opt/gitconfig'
refuses_over "the variable npm_config_registry" <<<'ENV npm_config_registry=https://example.com/'
refuses_over "the variable XDG_CONFIG_HOME" <<<'ENV XDG_CONFIG_HOME=/opt/config'
refuses_over "the variable PREFIX" <<<'ENV PREFIX=/opt/engine'
refuses_over "/etc/gitconfig, the entrypoint" <<<$'RUN rm /etc/gitconfig\nENTRYPOINT []'
commit < <(good && echo "FROM tools")
refuses "the image file doesn't end on the workspace's image"

test_ "one that can't be built, or doesn't start, leaves the image from before"
commit < <(good && echo "RUN echo made-up words && false")
refuses "the image file couldn't be built: "
commit < <(good && echo "RUN rm /usr/bin/true")
refuses "the image file makes a workspace that doesn't start"
[[ $("$packages" images | cut -d ' ' -f 1 | sort) == "$(printf '%s\n' "${made[@]}" | sort)" ]] || fail "one is gone"

test_ "one without a tool of Ubuntu's starts too, now and when it is gone back to"
commit < <(good && echo "RUN rm /usr/bin/dpkg-query")
build "$standard" || fail "it wasn't built"
made+=("$(<"$work/image")")
"$packages" starts "${made[-1]}" || fail "it doesn't start"

test_ "a full disk stops it before it starts"
commit < <(good)
ROOM=2 refuses "the disk has too little room: this build needs 25 GiB free, and 2 GiB are free"

test_ "it takes no other files for the commit's, and no other text than was agreed to"
sum=$(good | sha256sum | cut -d ' ' -f 1)
file_of() { "$packages" file "$standard" "$name" "$@" >"$work/image" 2>"$work/said"; }
other=$commit
commit=$agreed
! pack | file_of "$other" "$sum" "$file" || fail "it took another commit's files"
grep -q "doesn't have the commit $other" "$work/said" || fail "it didn't say so"
! pack | file_of "$agreed" "$(printf '%064d' 1)" "$file" || fail "it took another text"
grep -q "has another text" "$work/said" || fail "it didn't say so"
ln -s ../loop/Containerfile "$project/engine/link"
commit < <(good)
! pack | file_of "$commit" "$sum" engine/link || fail "it followed a link"
grep -q "isn't a file in the commit" "$work/said" || fail "it didn't say so"
! pack | head -c 100 | file_of "$commit" "$sum" "$file" || fail "it took a pack that was cut off"
grep -q "didn't come whole" "$work/said" || fail "it didn't say so"
for bad in -f ../x a/../b /etc/passwd 'a b' ''; do
  ! file_of "$commit" "$sum" "$bad" </dev/null || fail "it took '$bad' for a path"
done
leaves_nothing

test_ "afterwards only the images' own layers are left, and those go with them"
layers_of() { podman image inspect --format '{{range .RootFS.Layers}}{{println .}}{{end}}' "$1"; }
left() { podman images --all --quiet --no-trunc --filter label=v3studio-building | sort -u; }
"$packages" clean
for layer in $(left); do
  whose=''
  for image in "${made[@]}"; do
    if [[ $(layers_of "$image") == "$(layers_of "$layer")"* ]]; then whose=$image; fi
  done
  [[ -n $whose ]] || fail "it left a layer of no image: $(podman history --no-trunc "$layer" 2>&1 | head -n 5)"
done
"$packages" remove "${made[@]}"
made=()
"$packages" clean
[[ -z $(left) ]] || fail "it left layers: $(podman images --all --filter label=v3studio-building 2>&1)"
echo "image-file.sh: passed"
