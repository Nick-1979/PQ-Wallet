# PQ Wallet Chrome extension

This Manifest V3 extension packages its PQSB engine as Rust compiled to
WebAssembly. Lock creation, search, witness construction, and ECDSA signing run
inside the extension. It does not launch Python or install a companion process.

## Networks and scope

The extension supports Bitcoin Mainnet, Testnet 4, and Signet for
native SegWit addresses. Testnet 4 remains the initial selection. Mainnet
transactions move real BTC; the review screen shows the chosen network, full
input, recipient, amount, and fee before signing or broadcasting.

PQSB locks are single-use. The current spend flow requires exactly one
confirmed funding output and makes one output minus the estimated network fee.
It does not combine multiple UTXOs. The engine searches sequence and locktime
values in bounded batches so the popup can report progress. The popup must stay
open while the search runs. An unsuccessful batch returns a cursor and signing
continues from there.

On first use, create a wallet password. Vault records, including private
scalars and the ordinary ECDSA key, are encrypted in `chrome.storage.local`
with PBKDF2-SHA-256 and AES-256-GCM. The unlock credential is kept in
`chrome.storage.session` for the current Chrome session and is cleared when
Chrome closes. Existing plaintext vault records are encrypted when the
password is first created. Losing both the wallet password and an encrypted
backup makes those vault keys unrecoverable. The extension sends balance,
UTXO, and fee lookups to Mempool.space. During recovery phrase scans, it checks
derived addresses with Mempool.space and falls back to Blockstream Esplora when
a provider is throttled or temporarily unavailable. Each provider used can see
the queried addresses and request IP. Transactions are broadcast only after the
user presses the broadcast button.

Settings includes an encrypted backup export and import. The backup encrypts
vault records, recent-history cache, and wallet defaults with AES-GCM using a
passphrase-derived key (PBKDF2/SHA-256). The passphrase is never stored by the
extension; keep it separate from the backup file. Import merges records and
skips addresses already present. Vault records are encrypted both in live
extension storage and in the exported backup. Other local settings and cached
transaction history contain public information.

The home popup shows and locally caches the latest ten transactions for the
selected network, plus a per-network balance snapshot. It displays the cached
values immediately and refreshes balances and activity whenever the popup
opens. The Advanced section in Settings lists one-time vault addresses and
their current fresh, funded, or spent state.

## Build and checks

The compiled `wasm/pqsb_core.wasm` is included, so loading the unpacked
extension does not require Python, Rust, or another companion install. To
rebuild it from source, install the WASM target for the pinned Rust toolchain:

```sh
rustup +1.93.0 target add wasm32-unknown-unknown
PQSB_CARGO_VENDOR=/path/to/cargo-vendor npm --prefix extension run build:wasm
```

Load the `extension/` folder as an unpacked extension from `chrome://extensions`.

Parity checks compare all supported lock levels and Mainnet address creation
against the pinned Python implementation. A deliberately low-work test fixture
also checks that a complete signed transaction is byte-for-byte identical to
Python:

```sh
PQSB_CARGO_VENDOR=/path/to/cargo-vendor python3 extension/tests/parity.py
python3 extension/tests/parity_spend.py
npm --prefix extension run test:client
```

The low-work signing fixture is test-only and does not change production lock
levels. The test scripts need the reference checkout at
`/private/tmp/pqsb-nick-1979/pqai-btc-everything/implementation-app`, or the
`PQSB_REFERENCE_DIR` environment variable set to that path.
