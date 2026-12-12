# Poqum dApp connection lab

A small local page for exercising wallet discovery, account connection, message-sign requests, payment requests, and the blind-signing blocked state shown in `design/dapp signing/`.

## Run it

From the extension repository root, start a local static server:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open `http://127.0.0.1:8000/dapp/` in the same browser profile as the extension. Load the unpacked extension from this repository root, and reload it at `chrome://extensions` after source changes. Click the Poqum toolbar button while this tab is active, then use **Refresh** in the dApp. The extension uses the browser's one-tab `activeTab` grant to inject `window.poqum` for that tab. It also exposes a UniSat-method-compatible `window.unisat` alias only when no other wallet already owns that name.

## Current scope

The test dApp supports explicit connection approval, sharing one fresh address on the selected network, ECDSA Bitcoin message signing, one-recipient payment requests, and a blind-signing rejection demonstration. Payments open Poqum’s transaction review and PQSB signing flow. After approval, the provider returns `{ txid, signedTransactionHex }` to the dApp; the dApp can broadcast that signed transaction. Poqum does not broadcast dApp payment requests. The provider retains a generated payment request key in the tab’s `sessionStorage` until the wallet responds, so the dApp can repeat the same request after a reload. For recovery from a different tab or browser session, retain an explicit stable `idempotencyKey`: `poqum.sendBitcoin(address, amountSats, { idempotencyKey })`, or include it in `request('sendTransfer', params)`. Poqum binds the key to the origin, recipient, amount, and network, and returns the cached signed transaction for 30 minutes. The demo supplies an explicit key and keeps it in `sessionStorage` per recipient and amount while a request is unresolved. Invalid Testnet 4 SegWit addresses are rejected before the wallet review opens. Poqum rejects PSBT and raw transaction signing methods directly in the injected provider; the blind-signing button demonstrates this on the dApp page without opening a wallet popup. Message signatures use a deterministic identity key derived from the wallet recovery seed, not a PQSB vault key. They return a standard recoverable Bitcoin message signature and verify to the identity key’s P2PKH address, which is distinct from the connected PQSB receiving address. The wallet shows the full message before signing. Closing an approval window leaves the request pending so it can be reopened from the extension toolbar; rejecting returns an error to the dApp. Navigating away from or closing the requesting page cancels its unsigned pending requests. Disconnect clears the page’s cached account and emits `accountsChanged([])`.

This test dApp is included in the source archive and excluded from Chrome and Firefox store packages.
