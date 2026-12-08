import { mnemonicToSeedWebcrypto, validateMnemonic, wordlist } from './bip39.js';
import { HDKey } from '@scure/bip32';

const DERIVATION_VERSION = 1;
const PURPOSE = 10016;
const NETWORK_PATHS = Object.freeze({
  mainnet: { coinType: 0, networkIndex: 0 },
  testnet4: { coinType: 1, networkIndex: 4 },
  signet: { coinType: 1, networkIndex: 5 },
});

export function normalizeRecoveryPhrase(value) {
  if (typeof value !== 'string') throw new Error('Enter a valid recovery phrase.');
  const phrase = value.trim().normalize('NFKD').split(/\s+/u).join(' ');
  if (!validateMnemonic(phrase, wordlist)) throw new Error('The recovery phrase is invalid. Check the words and their order.');
  return phrase;
}

export async function seedFromRecoveryPhrase(value) {
  const phrase = normalizeRecoveryPhrase(value);
  return new Uint8Array(await mnemonicToSeedWebcrypto(phrase));
}

export function deriveVaultPath({ networkId, level, index }) {
  const network = NETWORK_PATHS[networkId];
  const numericLevel = Number(level);
  const numericIndex = Number(index);
  if (!network || !Number.isInteger(numericLevel) || numericLevel < 1
    || !Number.isSafeInteger(numericIndex) || numericIndex < 0 || numericIndex >= 0x80000000) {
    throw new Error('Invalid PQSB vault derivation parameters.');
  }
  return `m/${PURPOSE}'/${network.coinType}'/${network.networkIndex}'/${numericLevel}'/${numericIndex}'`;
}

export function deriveVaultEntropy(seedHex, params) {
  if (typeof seedHex !== 'string' || !/^[0-9a-f]{128}$/i.test(seedHex)) {
    throw new Error('This wallet keyring is invalid. Restore it from a backup.');
  }
  const path = deriveVaultPath(params);
  const seed = Uint8Array.from(seedHex.match(/../g), (byte) => Number.parseInt(byte, 16));
  let root;
  try {
    root = HDKey.fromMasterSeed(seed);
    const child = root.derive(path);
    try {
      const childPrivateKey = child.privateKey;
      if (!childPrivateKey || childPrivateKey.length !== 32) throw new Error('Could not derive the PQSB vault key.');
      const entropy = new Uint8Array(childPrivateKey);
      childPrivateKey.fill(0);
      return { entropy, path };
    } finally {
      child.wipePrivateData();
    }
  } finally {
    root?.wipePrivateData();
    seed.fill(0);
  }
}

export function keyringFormat(seedHex, vaults = {}, nextIndex = 0) {
  if (!/^[0-9a-f]{128}$/i.test(String(seedHex || ''))) throw new Error('This wallet keyring is invalid.');
  if (!Number.isSafeInteger(Number(nextIndex)) || Number(nextIndex) < 0 || Number(nextIndex) >= 0x80000000) throw new Error('This wallet keyring index is invalid.');
  return {
    format: 'pq-wallet-keyring-v1',
    derivationVersion: DERIVATION_VERSION,
    seed: seedHex.toLowerCase(),
    nextIndex: Number(nextIndex),
    vaults,
  };
}

export { DERIVATION_VERSION };
