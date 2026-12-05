#!/bin/sh
# Signs a V3 Studio release with the owner's release key, on the owner's own machine. The release
# workflow leaves each release as a draft; this downloads its SHA256SUMS, signs it with
# `ssh-keygen -Y sign`, checks the signature against the key the install scripts carry, and uploads
# SHA256SUMS.sig to the draft. Publishing stays a separate step, after this.
#
#   scripts/sign-release.sh v1.2.3 [path/to/private-key]
#
# The key defaults to ~/.ssh/v3studio-release (see docs/operations/08_release-signing.md). Needs
# gh (signed in, with access to the repository), ssh-keygen from OpenSSH 8.1 or later, and git.
set -eu

repo="${V3STUDIO_RELEASE_REPOSITORY:-horststaley/v3studio}"
namespace="v3studio-release"
fail() {
  printf 'sign-release: %s\n' "$1" >&2
  exit 1
}

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || fail "usage: scripts/sign-release.sh <tag> [private-key]"
tag="$1"
key="${2:-$HOME/.ssh/v3studio-release}"
case "$tag" in
  v[0-9]*) ;;
  *) fail "the tag must look like v1.2.3, not ${tag}" ;;
esac
[ -f "$key" ] || fail "no private key at ${key}"
[ -f "${key}.pub" ] || fail "no public key at ${key}.pub"
command -v gh >/dev/null 2>&1 || fail "gh is required"
command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen is required"

# The key the install scripts, server and desktop app check: signing with any other is useless.
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
pinned="$(sed -n "s/^release_key='\(.*\)'\$/\1/p" "${root}/scripts/install.sh")"
[ -n "$pinned" ] || fail "scripts/install.sh has no release key yet; add the public key first"
[ "$(cut -d' ' -f1-2 < "${key}.pub")" = "$(printf '%s\n' "$pinned" | cut -d' ' -f1-2)" ] ||
  fail "${key}.pub is not the release key in scripts/install.sh"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

[ "$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft)" = "true" ] ||
  fail "${tag} is not a draft release of ${repo}; sign it before publishing"
gh release download "$tag" --repo "$repo" --pattern SHA256SUMS --dir "$work"

printf 'SHA256SUMS of %s:\n\n' "$tag"
cat "${work}/SHA256SUMS"
printf '\nSign these checksums? [y/N] '
read -r answer
[ "$answer" = "y" ] || [ "$answer" = "Y" ] || fail "not signed"

ssh-keygen -Y sign -f "$key" -n "$namespace" "${work}/SHA256SUMS"
printf '%s namespaces="%s" %s\n' "$namespace" "$namespace" "$pinned" > "${work}/allowed_signers"
ssh-keygen -Y verify -f "${work}/allowed_signers" -I "$namespace" -n "$namespace" \
  -s "${work}/SHA256SUMS.sig" < "${work}/SHA256SUMS" ||
  fail "the new signature does not verify; nothing was uploaded"

gh release upload "$tag" "${work}/SHA256SUMS.sig" --repo "$repo" --clobber
printf '\nUploaded SHA256SUMS.sig to the %s draft. Publish it with:\n\n' "$tag"
printf '  gh release edit %s --repo %s --draft=false\n' "$tag" "$repo"
