#!/usr/bin/env python3
"""Compare a deliberately easy test-only PQSB spend between WASM and Python."""
import json
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
EXT = ROOT / "extension"
WASM = EXT / "engine/target/wasm32-unknown-unknown/release/pqsb_core.wasm"
REFERENCE = pathlib.Path(os.environ.get(
    "PQSB_REFERENCE_DIR",
    "/private/tmp/pqsb-nick-1979/pqai-btc-everything/implementation-app",
))
if not REFERENCE.is_dir():
    raise SystemExit(f"Python PQSB reference not found: {REFERENCE}")
if not WASM.is_file():
    raise SystemExit(f"WASM is missing: {WASM}; run npm --prefix extension run build:wasm first")
sys.path.insert(0, str(REFERENCE))
from qsb2 import p2wsh_pins  # noqa: E402
from qsb2 import ecc  # noqa: E402
from qsb2.script import hash160  # noqa: E402
from qsb2.tx import Input, Tx, script_of_address, segwit_address  # noqa: E402

funding_txid = "12" * 32
amount = 100_000
fee = 1_500
mainnet_destination = segwit_address("main", 0, hash160(ecc.compress(ecc.mul(1))))
cases = [
    ("testnet4", "test", "tb1qd0qrkwwvtjtuumn9rjktcpzvcnwkgey8rc4rku"),
    ("mainnet", "main", mainnet_destination),
]
for network_id, python_network, destination in cases:
    lock = p2wsh_pins.PinLock.level(80, test=True)
    tx = Tx(version=2)
    tx.inputs.append(Input(funding_txid, 0))
    tx.outputs.append((amount - fee, script_of_address(destination, python_network)))
    request = {
        "action": "sign-spend",
        "lockData": {"networkId": network_id, "lock": p2wsh_pins.to_json(lock, python_network)},
        "networkId": network_id,
        "fundingTxid": funding_txid,
        "fundingVout": 0,
        "amountSats": amount,
        "destination": destination,
        "txHex": tx.serialize(False).hex(),
        "maxTries": 100_000,
    }
    result = subprocess.run(
        ["node", str(EXT / "tests/wasm_runner.mjs"), str(WASM)],
        input=json.dumps(request, separators=(",", ":")) + "\n",
        text=True,
        capture_output=True,
        check=True,
    )
    actual = json.loads(result.stdout)
    if not actual.get("complete"):
        raise SystemExit(f"{network_id}: WASM did not find a spend in {actual.get('tries')} test tries")

    solution, python_tries = lock.search(tx, amount, limit=100_000)
    if solution is None:
        raise SystemExit(f"{network_id}: Python test-level search did not find a spend")
    tx.inputs[0].witness = lock.witness(tx, amount, solution)
    expected = tx.serialize().hex()
    if actual["signedTx"] != expected:
        raise SystemExit(f"{network_id}: WASM signed transaction differs from the Python reference")
    if actual["txid"] != tx.txid() or actual["tries"] != python_tries:
        raise SystemExit(f"{network_id}: WASM transaction ID or search count differs from the Python reference")
    print(f"ok   {network_id}: test-level signed witness matches Python byte-for-byte ({python_tries} tries)")
