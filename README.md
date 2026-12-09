# PQ Wallet

PQ Wallet is a browser extension for creating and managing Bitcoin vaults that
use PQSB, a post-quantum signature scheme. The extension includes a Rust engine
compiled to WebAssembly.

## Features

- Create a wallet with a 24-word recovery phrase and an encryption password.
- Create PQSB vaults and sign spends in the extension.
- Restore a wallet from its recovery phrase or an encrypted backup.
- Export and import encrypted backups.
- View balances and transaction activity for saved vaults.
- Search derived addresses during recovery and restore matching vaults.

## Supported networks

The extension supports Bitcoin Mainnet and Testnet 4. Testnet 4 is selected by
default. Mainnet transactions use real bitcoin; review the network, recipient,
amount, inputs, and fee before signing or broadcasting.

PQSB vaults are single-use. The current spend flow spends one confirmed funding
output at a time.

## Install in Chrome

1. Download or clone this repository.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Choose **Load unpacked** and select this repository folder.

## Development

Node.js and npm are needed for the JavaScript build and client checks. The
compiled engine is included at `wasm/pqsb_core.wasm`, so it is not necessary to
build the Rust code just to load the extension.

Install the JavaScript dependencies with:

```sh
npm install
```

To rebuild the WebAssembly engine, install Rust toolchain 1.93.0 and its WASM
target, then run:

```sh
rustup +1.93.0 target add wasm32-unknown-unknown
npm run build:wasm
```

Run the client checks with:

```sh
npm run test:client
```

## Wallet security and backups

Wallet data is encrypted locally with AES-256-GCM. The encryption key is
derived from the wallet password with PBKDF2-SHA-256. Keep the recovery phrase
and encrypted backups safe. PQ Wallet cannot recover a forgotten password.

Balance, UTXO, and fee lookups use Mempool.space. Recovery searches also use
Blockstream Esplora as a fallback. Both services can see queried addresses and
the request IP.
