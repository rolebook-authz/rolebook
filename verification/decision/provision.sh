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
cd -- "$1"
rm -f z3
if [ ! -f "$archive.zip" ]; then
  # Only a complete download gets the archive's name, so an aborted one is never taken for the archive.
  if ! curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 300 \
    -o "$archive.zip.tmp" "$release/$archive.zip"; then
    rm -f "$archive.zip.tmp"
    fail "could not download $release/$archive.zip"
  fi
  mv "$archive.zip.tmp" "$archive.zip"
fi
if ! matches "$archive_sha256" "$archive.zip"; then
  rm -f "$archive.zip"
  fail "$archive.zip does not match its pinned SHA-256; it was not extracted"
fi
unzip -q -o -j "$archive.zip" "$archive/bin/z3" -d . >&2 || fail "could not extract $archive/bin/z3"
if ! matches "$executable_sha256" z3; then
  rm -f z3
  fail "$archive/bin/z3 does not match its pinned SHA-256; it was not run"
fi
chmod +x z3
printf '%s\n' "$(pwd)/z3"
