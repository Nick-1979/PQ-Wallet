#!/usr/bin/env python3
"""Byte-for-byte WASM/Python parity checks for the PQSB script builder."""
import json
import os
import pathlib
import argparse
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
EXT = ROOT / "extension"
ENGINE = EXT / "engine"
REFERENCE = pathlib.Path(os.environ.get(
    "PQSB_REFERENCE_DIR",
    "/private/tmp/pqsb-nick-1979/pqai-btc-everything/implementation-app",
))
LEVELS = (64, 72, 80, 87, 88, 95)
VENDOR = os.environ.get("PQSB_CARGO_VENDOR")
TOOLCHAIN = os.environ.get("PQSB_RUST_TOOLCHAIN", "1.93.0")
CARGO = ["cargo", f"+{TOOLCHAIN}"]
CARGO_CONFIG = (["--config", 'source.crates-io.replace-with="vendored-sources"',
                 "--config", f'source.vendored-sources.directory="{VENDOR}"'] if VENDOR else [])


def fail(message):
    print(f"FAIL: {message}", file=sys.stderr)
    raise SystemExit(1)


if not REFERENCE.is_dir():
    fail(f"Python reference checkout not found: {REFERENCE}; set PQSB_REFERENCE_DIR")
if not shutil.which("cargo") or not shutil.which("node"):
    fail("cargo and node are required")
sys.path.insert(0, str(REFERENCE))
from qsb2 import p2wsh_pins  # noqa: E402
from qsb2.tx import p2wsh_address  # noqa: E402

parser = argparse.ArgumentParser()
parser.add_argument("--native", action="store_true", help="run the same core natively when the wasm std target is unavailable")
args = parser.parse_args()

requests = []
expected = []
for bits in LEVELS:
    lock = p2wsh_pins.PinLock.level(bits)
    script_request = {
        "action": "build-script",
        "level": bits,
        "commitments": [item.hex() for item in lock.coms],
        "pubkey": lock.pub.hex(),
    }
    requests.append(script_request)
    expected.append(p2wsh_pins.script_of(lock.coms, lock.pub, lock.D, lock.k).hex())
    requests.append({
        "action": "create-lock",
        "level": bits,
        "networkId": "testnet4",
        "entropy": (bytes([bits]) + bytes(31)).hex(),
    })
requests.append({
    "action": "create-lock",
    "level": 72,
    "networkId": "mainnet",
    "entropy": (b"mainnet" + bytes(25)).hex(),
})
payload = "".join(json.dumps(item, separators=(",", ":")) + "\n" for item in requests)

if args.native:
    result = subprocess.run(
        [*CARGO, "run", "--offline", "--quiet", "--manifest-path", str(ENGINE / "Cargo.toml"), *CARGO_CONFIG, "--bin", "native_parity"],
        input=payload, text=True, capture_output=True, check=True,
    )
else:
    wasm = ENGINE / "target/wasm32-unknown-unknown/release/pqsb_core.wasm"
    target = subprocess.run(
        ["rustup", f"+{TOOLCHAIN}", "target", "list", "--installed"], text=True, capture_output=True, check=True
    ).stdout.split()
    if "wasm32-unknown-unknown" not in target:
        fail(f"WASM target is not installed for Rust {TOOLCHAIN}. Run: rustup +{TOOLCHAIN} target add wasm32-unknown-unknown (or use --native for a host-core check)")
    subprocess.run(
        [*CARGO, "build", "--offline", "--release", "--target", "wasm32-unknown-unknown", "--manifest-path", str(ENGINE / "Cargo.toml"), *CARGO_CONFIG],
        check=True,
    )
    if not wasm.is_file():
        fail(f"WASM build did not produce {wasm}")
    result = subprocess.run(
        ["node", str(EXT / "tests/wasm_runner.mjs"), str(wasm)],
        input=payload, text=True, capture_output=True, check=True,
    )
actual = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
if len(actual) != len(requests):
    fail(f"WASM returned {len(actual)} result(s), expected {len(requests)}")
for i, bits in enumerate(LEVELS):
    script_result, lock_result = actual[i * 2:i * 2 + 2]
    if script_result.get("script") != expected[i]:
        fail(f"level {bits}: WASM script differs from Python")
    engine_name = "Rust-native core" if args.native else "WASM"
    print(f"ok   level {bits}: {engine_name} script matches Python byte-for-byte ({len(expected[i]) // 2} bytes)")

    try:
        lock_data = lock_result["lock"]
        restored = p2wsh_pins.from_json(lock_data)
        expected_json = p2wsh_pins.to_json(restored, lock_data["network"])
        address = p2wsh_address(lock_data["network"], restored.script)
    except Exception as error:
        fail(f"level {bits}: generated lock does not reopen with Python: {error}")
    if lock_result.get("level") != bits or lock_result.get("networkId") != "testnet4":
        fail(f"level {bits}: generated lock metadata differs")
    if lock_data != expected_json or lock_result.get("address") != address:
        fail(f"level {bits}: generated lock JSON or address differs from Python")
    print(f"ok   level {bits}: created lock reopens in Python and its tb1 address matches")

mainnet = actual[-1]
try:
    restored = p2wsh_pins.from_json(mainnet["lock"])
    mainnet_json = p2wsh_pins.to_json(restored, "main")
    mainnet_address = p2wsh_address("main", restored.script)
except Exception as error:
    fail(f"Mainnet level 72 lock does not reopen with Python: {error}")
if mainnet.get("networkId") != "mainnet" or mainnet.get("address") != mainnet_address or mainnet["lock"] != mainnet_json:
    fail("Mainnet level 72 lock JSON or bc1 address differs from Python")
print("ok   Mainnet level 72: WASM creates a bc1 address and Python reopens the lock")
