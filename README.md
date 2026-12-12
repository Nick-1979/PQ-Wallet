# Poqum Wallet

Poqum Wallet is a browser extension for creating and managing **Post-Quantum
Bitcoin Vaults**. It uses PQSB signatures and includes a Rust engine compiled
to WebAssembly.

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

Chrome 116 or later is required for the side panel.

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
and encrypted backups safe. Poqum Wallet cannot recover a forgotten password.

Balance, UTXO, and transaction lookups use Mempool.space. Fee estimates try
Mempool.space first and fall back to Blockstream Esplora if it is unavailable.
Recovery searches can also fall back to Blockstream Esplora. Both services can
see queried addresses and the request IP.

Opening Poqum from the browser toolbar grants temporary access to the active
tab so the extension can inject its dApp provider there. The site receives no
address until you approve the connection request. Poqum shares one fresh
receiving address on the selected network; transaction signing and payments
are not supported by this connection yet.

## Privacy and license

See the [Privacy Policy](PRIVACY.md) for details about local storage, network
requests, and service providers. Poqum Wallet's original code is licensed
under the [Apache License 2.0](LICENSE). PQSB-derived portions are covered by
Espresso Systems' [MIT License](LICENSE-PQSB). Bundled third-party components
retain their own licenses; font license terms are listed in
[fonts/LICENSES.txt](fonts/LICENSES.txt).
