#!/usr/bin/env bash
# Builds the program that Codjiva starts on a remote machine (crates/codjiva-helper).
#
# Usage: scripts/build-helper.sh <target> <output folder>
#
# `<target>` is one of
#   linux-x86_64   linux-aarch64   macos-x86_64   macos-aarch64
#
# A Linux program is static: it is one file that needs no library of the machine, so that it
# also starts on a system older than the one it was built on. It is built on Linux, and needs
# the package `musl-tools`. A macOS program is built on macOS, for either processor.
#
# The folder gets two files:
#   codjiva-helper-<target>                 the program. An app that was not built by the release
#                                           workflow takes it from the folder `helpers` of its
#                                           settings folder.
#   codjiva-helper-<version>-<target>.gz    the same, packed, as a release has it.
#
# On macOS the program is signed with the certificate that APPLE_SIGNING_IDENTITY names, when
# that variable is set and the certificate is in a keychain. Without it, the program gets the
# signature without a name that a Mac with Apple silicon needs to start it.
set -euo pipefail
target="${1:-}"
out="${2:-}"
case "$target" in
  linux-x86_64) triple=x86_64-unknown-linux-musl ;;
  linux-aarch64) triple=aarch64-unknown-linux-musl ;;
  macos-x86_64) triple=x86_64-apple-darwin ;;
  macos-aarch64) triple=aarch64-apple-darwin ;;
  *) triple= ;;
esac
if [ -z "$triple" ] || [ -z "$out" ]; then
  echo "usage: $0 linux-x86_64|linux-aarch64|macos-x86_64|macos-aarch64 <output folder>" >&2
  exit 1
fi
mkdir -p "$out"
out="$(cd "$out" && pwd)"
cd "$(dirname "$0")/.."
version="$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -1)"

rustup target add "$triple"
if [[ "$target" == linux-* ]]; then
  # The C code of the parsers and of the encryption library is compiled for the same system.
  export "CC_${triple//-/_}=musl-gcc"
fi
cargo build --release -p codjiva-helper --target "$triple"

program="$out/codjiva-helper-$target"
cp "${CARGO_TARGET_DIR:-target}/$triple/release/codjiva-helper" "$program"
strip "$program"
if [[ "$target" == macos-* ]]; then
  # `strip` changes the file, so it is signed after that.
  if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
    codesign --force --options runtime --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$program"
  else
    codesign --force --sign - "$program"
  fi
fi
gzip -9 -n -c "$program" >"$out/codjiva-helper-$version-$target.gz"
ls -l "$out"
