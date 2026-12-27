#!/usr/bin/env bash
# Builds the engine and puts the .wasm where the Arcade coach loads it. With --check it only
# compares the committed file with a fresh build. Needs the wasm32-unknown-unknown target.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
shipped="$root/../commons/web/src/arcade/coach/tetris-engine.wasm"
target=wasm32-unknown-unknown

sysroot=$(rustc --print sysroot)
# Panic messages hold source paths, so map the local ones to names that are the same everywhere.
export RUSTFLAGS="--remap-path-prefix=$root=/tetris-engine --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$sysroot=/rust"
export CARGO_PROFILE_RELEASE_STRIP=symbols CARGO_TARGET_DIR="$root/target/shipped"
cd "$root"
cargo build --locked --release --lib --target "$target" -j 2
built="$CARGO_TARGET_DIR/$target/release/tetris_engine.wasm"

if LC_ALL=C grep -aq "$HOME" "$built"; then
  echo "The build contains a path under $HOME." >&2
  exit 1
fi
if [[ "${1:-}" == --check ]]; then
  cmp "$built" "$shipped" && echo "The shipped .wasm is up to date."
else
  cp "$built" "$shipped"
  chmod 644 "$shipped"
  ls -l "$shipped"
fi
