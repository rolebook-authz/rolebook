#!/bin/sh
# Downloads the pinned official Z3 archive for this platform into <directory> and prints the absolute
# path of the extracted executable. The pins come from manifest.json beside this script. The archive
# is hashed before extraction and the executable before its path is printed; any mismatch stops here.
# An archive that is already in <directory> is reused only if it matches the same pin.
set -eu

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <directory>" >&2
  exit 1
fi

fail() {
  echo "provision z3: $1" >&2
  exit 1
}

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) platform=linux-x64 ;;
  Darwin/arm64) platform=darwin-arm64 ;;
  *) fail "no pinned Z3 build for $(uname -s)/$(uname -m)" ;;
esac

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
pin() {
  value=$(jq -er ".solver$1 | strings" "$here/manifest.json") || fail "manifest.json has no .solver$1"
  printf '%s' "$value"
}
release=$(pin .release)
archive=$(pin ".platforms[\"$platform\"].archive")
archive_sha256=$(pin ".platforms[\"$platform\"].archiveSha256")
executable_sha256=$(pin ".platforms[\"$platform\"].executableSha256")

# Exactly "<64 hex digits>  <file>" on standard input, so a malformed pin cannot pass as "nothing to check".
matches() {
  printf '%s' "$1" | grep -Eqx '[0-9a-f]{64}' || fail "malformed SHA-256 pin for $2"
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$1" "$2" | sha256sum -c - >&2
  else
    printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c - >&2
  fi
}

mkdir -p -- "$1"
CDPATH='' cd -- "$1"

# Everything is downloaded, extracted and verified in a directory of this process alone, inside the
# destination so that each mv is an atomic rename. Runs that share the destination never see each
# other's partial files, and an aborted or interrupted run leaves nothing behind.
work=
trap '[ -z "$work" ] || rm -rf -- "$work"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
work=$(mktemp -d ./.provision.XXXXXX) || fail "could not create a temporary directory"

cached=
if [ -f "$archive.zip" ]; then
  cached=yes
  cp "$archive.zip" "$work/$archive.zip"
elif ! curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 300 \
  -o "$work/$archive.zip" "$release/$archive.zip"; then
  fail "could not download $release/$archive.zip"
fi
if ! matches "$archive_sha256" "$work/$archive.zip"; then
  [ -z "$cached" ] || rm -f "$archive.zip"
  fail "$archive.zip does not match its pinned SHA-256; it was not extracted"
fi
unzip -q -o -j "$work/$archive.zip" "$archive/bin/z3" -d "$work" >&2 ||
  fail "could not extract $archive/bin/z3"
matches "$executable_sha256" "$work/z3" ||
  fail "$archive/bin/z3 does not match its pinned SHA-256; it was not run"
chmod +x "$work/z3"

# mv would move into a directory of that name instead of replacing it.
[ ! -d z3 ] || fail "$(pwd)/z3 is a directory"
[ -n "$cached" ] || mv -f "$work/$archive.zip" "$archive.zip"
mv -f "$work/z3" z3
printf '%s\n' "$(pwd)/z3"
