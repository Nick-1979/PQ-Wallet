#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TOOLCHAIN=${PQSB_RUST_TOOLCHAIN:-1.93.0}

rustup "+$TOOLCHAIN" target list --installed | grep -qx wasm32-unknown-unknown || {
  echo "Install the WASM target with: rustup +$TOOLCHAIN target add wasm32-unknown-unknown" >&2
  exit 1
}

if [ -n "${PQSB_CARGO_VENDOR:-}" ]; then
  cargo "+$TOOLCHAIN" build --offline --release --target wasm32-unknown-unknown --manifest-path "$ROOT/engine/Cargo.toml" \
    --config 'source.crates-io.replace-with="vendored-sources"' \
    --config "source.vendored-sources.directory=\"$PQSB_CARGO_VENDOR\""
else
  cargo "+$TOOLCHAIN" build --release --target wasm32-unknown-unknown --manifest-path "$ROOT/engine/Cargo.toml"
fi
mkdir -p "$ROOT/wasm"
cp "$ROOT/engine/target/wasm32-unknown-unknown/release/pqsb_core.wasm" "$ROOT/wasm/pqsb_core.wasm"
chmod 644 "$ROOT/wasm/pqsb_core.wasm"
echo "Built $ROOT/wasm/pqsb_core.wasm"
