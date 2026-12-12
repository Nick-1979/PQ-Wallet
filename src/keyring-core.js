import { mnemonicToSeedWebcrypto, validateMnemonic, wordlist } from './bip39.js';
import { HDKey } from '@scure/bip32';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58check } from '@scure/base';

const bitcoinBase58check = base58check(sha256);
const DERIVATION_VERSION = 1;
const PURPOSE = 10016;
const NETWORK_PATHS = Object.freeze({
  mainnet: { coinType: 0, networkIndex: 0 },
  testnet4: { coinType: 1, networkIndex: 4 },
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

export function signIdentityMessage(seedHex, networkId, message) {
  if (typeof seedHex !== 'string' || !/^[0-9a-f]{128}$/i.test(seedHex)) {
    throw new Error('This wallet keyring is invalid. Restore it from a backup.');
  }
  if (typeof message !== 'string' || message.length === 0 || message.length > 4096) {
    throw new Error('A signed message must contain between 1 and 4,096 characters.');
  }
  const network = NETWORK_PATHS[networkId];
  if (!network) throw new Error('Choose a supported Bitcoin network before signing a message.');
  const messageBytes = new TextEncoder().encode(message);
  if (messageBytes.length > 4096) throw new Error('A signed message must be no larger than 4 KB.');

  const seed = Uint8Array.from(seedHex.match(/../g), (byte) => Number.parseInt(byte, 16));
  let root;
  let child;
  let privateKey;
  try {
    root = HDKey.fromMasterSeed(seed);
    child = root.derive(`m/44'/${network.coinType}'/0'/0/0`);
    privateKey = child.privateKey;
    const publicKey = child.publicKey;
    if (!privateKey || privateKey.length !== 32 || !publicKey) {
      throw new Error('Could not derive the wallet identity key.');
    }

    const magic = new TextEncoder().encode('Bitcoin Signed Message:\n');
    const compactSize = (length) => length < 253
      ? Uint8Array.of(length)
      : Uint8Array.of(253, length & 255, length >>> 8 & 255);
    const payload = concatBytes(compactSize(magic.length), magic, compactSize(messageBytes.length), messageBytes);
    const digest = sha256(sha256(payload));
    const recovered = secp256k1.sign(digest, privateKey, { prehash: false, format: 'recovered' });
    const signatureBytes = concatBytes(Uint8Array.of(31 + recovered[0]), recovered.subarray(1));
    const addressVersion = network.coinType === 0 ? 0 : 111;
    const address = bitcoinBase58check.encode(concatBytes(Uint8Array.of(addressVersion), ripemd160(sha256(publicKey))));
    return { address, signatureBytes };
  } finally {
    privateKey?.fill(0);
    child?.wipePrivateData();
    root?.wipePrivateData();
    seed.fill(0);
    messageBytes.fill(0);
  }
}

function concatBytes(...arrays) {
  const result = new Uint8Array(arrays.reduce((length, array) => length + array.length, 0));
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }
  return result;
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
