#!/usr/bin/env bash
# The AUR PKGBUILD for one release, with that release's real SHA-256 for each CPU's archive in
# place of the repository copy's 'SKIP': the repository copy is written before the release is
# built, so it can't know them. release.yml runs this once the release's SHA256SUMS exists and
# keeps what it prints as the run's aur-pkgbuild artifact, ready to publish to the AUR.
#
#   scripts/aur-pkgbuild.sh <PKGBUILD> <SHA256SUMS> <version>  > PKGBUILD
#
# pkgver is set to <version> and pkgrel to 1, with a warning when the repository copy said
# otherwise. It stops when SHA256SUMS has no line for one of the two archives.
set -euo pipefail

if (($# != 3)); then
  echo "usage: $0 <PKGBUILD> <SHA256SUMS> <version>" >&2
  exit 2
fi
pkgbuild="$1"
sums="$2"
version="${3#v}"

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$ ]] || {
  echo "aur-pkgbuild: $3 is not a version" >&2
  exit 2
}

# The SHA-256 SHA256SUMS lists for a file, or nothing.
sum_of() { awk -v file="$1" '$2 == file && $1 ~ /^[0-9a-f]{64}$/ { print $1; exit }' "$sums"; }

x64="$(sum_of "vibeforge-$version-linux-x64.tar.zst")"
arm64="$(sum_of "vibeforge-$version-linux-arm64.tar.zst")"
[[ -n "$x64" ]] || { echo "aur-pkgbuild: $sums has no SHA-256 for vibeforge-$version-linux-x64.tar.zst" >&2; exit 1; }
[[ -n "$arm64" ]] || { echo "aur-pkgbuild: $sums has no SHA-256 for vibeforge-$version-linux-arm64.tar.zst" >&2; exit 1; }

was="$(sed -n 's/^pkgver=//p' "$pkgbuild" | head -n 1)"
if [[ "$was" != "$version" ]]; then
  echo "::warning title=AUR PKGBUILD::packaging/aur/PKGBUILD says pkgver=$was; the one made for this release says $version." >&2
fi

out="$(mktemp "${TMPDIR:-/tmp}/aur-pkgbuild.XXXXXX")"
trap 'rm -f "$out"' EXIT
sed \
  -e "s/^pkgver=.*/pkgver=$version/" \
  -e "s/^pkgrel=.*/pkgrel=1/" \
  -e "s/^sha256sums_x86_64=.*/sha256sums_x86_64=('$x64')/" \
  -e "s/^sha256sums_aarch64=.*/sha256sums_aarch64=('$arm64')/" \
  "$pkgbuild" >"$out"
if grep -q "^sha256sums.*'SKIP'" "$out"; then
  echo "aur-pkgbuild: a checksum is still SKIP; is the sha256sums line in $pkgbuild where it was?" >&2
  exit 1
fi
cat "$out"
