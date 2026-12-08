# PQ Wallet keyring v1

## Secret storage

On wallet creation, PQ Wallet validates the 24-word BIP39 phrase and derives its 64-byte BIP39 seed with the empty BIP39 passphrase. The phrase is cleared from the popup after password creation. The seed is stored only inside the wallet's AES-256-GCM ciphertext; the password-derived key uses PBKDF2-HMAC-SHA-256 with 600,000 iterations. The encrypted payload also stores the vault map and the next derivation index.

## PQSB vault derivation

Version 1 uses `@scure/bip32` and hardened BIP32 derivation. A vault's 32-byte child private key is passed as entropy to the existing PQSB WASM lock generator. The path is:

```text
m/10016'/coinType'/networkIndex'/level'/index'
```

| Network | coinType | networkIndex |
| --- | ---: | ---: |
| Bitcoin mainnet | 0 | 0 |
| Testnet 4 | 1 | 4 |
| Signet | 1 | 5 |

`10016'` is PQ Wallet's application-specific purpose. The level is the selected PQSB security level. The encrypted wallet stores a monotonically increasing index; each lock record stores its path, derivation version, network, and level. The index is reserved inside the same serialized wallet update as lock creation so concurrent creates cannot reuse it. Unsuccessful lock creation does not commit the index.

This is a PQ Wallet derivation convention, not a standardized Bitcoin address path. The phrase is not compatible with another wallet's derivation scheme. Any future path changes must use a new derivation version and preserve v1 recovery.

## Existing vaults and backup

Wallets created before the keyring format keep their existing lock records. When unlocked, the extension asks to attach a recovery phrase for future locks. Those older random locks are not derivable from the newly attached phrase; keep the encrypted PQ Wallet backup for them. The encrypted backup continues to include the full lock files needed to spend those vaults.

Phrase entry and full address rescan on a fresh profile are not part of this keyring foundation yet. Until that restore flow is implemented, use the encrypted backup to restore vault records; the phrase is used by this profile to derive new vaults and will be needed by the future phrase-restore flow.

## Signing boundary

`@scure/bip32` derives child key material only. The existing PQSB WASM module still generates lock scripts and constructs/signs PQSB spends. `bitcoinjs-lib` is not included because this flow does not use its ordinary PSBT signer; adding it would not replace the PQSB witness generation or nonce search.
