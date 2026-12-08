import { loadPqsbWasm } from './pqsb-wasm.js';

let corePromise;
let lockWriteQueue = Promise.resolve();
const LOCKS_KEY = 'pq-wallet-pqsb-locks-v1';
const WALLET_KEY = 'pq-wallet-encrypted-wallet-v1';
const SESSION_KEY = 'pq-wallet-unlock-session-v1';
const PBKDF2_ITERATIONS = 600_000;
let cachedPassphrase = null;
let cachedKey = null;

if (chrome.storage.session?.setAccessLevel) chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

function toBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function deriveWalletKey(passphrase, salt, usages) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

async function sessionPassphrase() {
  if (cachedPassphrase) return cachedPassphrase;
  const session = await chrome.storage.session.get(SESSION_KEY);
  if (typeof session[SESSION_KEY] !== 'string' || !session[SESSION_KEY]) throw new Error('Unlock PQ Wallet to continue.');
  cachedPassphrase = session[SESSION_KEY];
  return cachedPassphrase;
}

async function decryptVaults(config, passphrase) {
  const key = await deriveWalletKey(passphrase, fromBase64(config.salt), ['encrypt', 'decrypt']);
  let plaintext;
  try {
    plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(config.iv) }, key, fromBase64(config.ciphertext));
  } catch {
    throw new Error('That password did not unlock this wallet. Try again.');
  }
  const vaults = JSON.parse(new TextDecoder().decode(plaintext));
  if (!vaults || typeof vaults !== 'object' || Array.isArray(vaults)) throw new Error('Encrypted wallet data is invalid. Restore from a backup.');
  return { vaults, key };
}

async function readLocks() {
  const stored = await chrome.storage.local.get([WALLET_KEY, LOCKS_KEY]);
  const config = stored[WALLET_KEY];
  if (!config) {
    if (stored[LOCKS_KEY] && typeof stored[LOCKS_KEY] === 'object' && !Array.isArray(stored[LOCKS_KEY])) return stored[LOCKS_KEY];
    return {};
  }
  const passphrase = await sessionPassphrase();
  if (!cachedKey) {
    const unlocked = await decryptVaults(config, passphrase);
    cachedKey = unlocked.key;
    return unlocked.vaults;
  }
  try {
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(config.iv) }, cachedKey, fromBase64(config.ciphertext));
    const vaults = JSON.parse(new TextDecoder().decode(plaintext));
    if (!vaults || typeof vaults !== 'object' || Array.isArray(vaults)) throw new Error();
    return vaults;
  } catch {
    cachedKey = null;
    const unlocked = await decryptVaults(config, passphrase);
    cachedKey = unlocked.key;
    return unlocked.vaults;
  }
}

async function writeLocks(locks) {
  const stored = await chrome.storage.local.get(WALLET_KEY);
  const config = stored[WALLET_KEY];
  if (!config) throw new Error('Create a wallet password before saving vaults.');
  const passphrase = await sessionPassphrase();
  if (!cachedKey) cachedKey = (await decryptVaults(config, passphrase)).key;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(locks));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cachedKey, plaintext);
  await chrome.storage.local.set({ [WALLET_KEY]: { ...config, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) } });
  await chrome.storage.local.remove(LOCKS_KEY);
}

async function createWalletPassword(message) {
  const passphrase = typeof message.passphrase === 'string' ? message.passphrase : '';
  if (passphrase.length < 8 || !/[a-z]/.test(passphrase) || !/[A-Z]/.test(passphrase) || !(/[0-9]/.test(passphrase) || /[^A-Za-z0-9]/.test(passphrase))) {
    throw new Error('Use 8+ characters with upper and lower case letters and a number or symbol.');
  }
  const stored = await chrome.storage.local.get([WALLET_KEY, LOCKS_KEY]);
  if (stored[WALLET_KEY]) throw new Error('A wallet password is already set. Unlock the wallet instead.');
  const locks = stored[LOCKS_KEY] && typeof stored[LOCKS_KEY] === 'object' && !Array.isArray(stored[LOCKS_KEY]) ? stored[LOCKS_KEY] : {};
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveWalletKey(passphrase, salt, ['encrypt', 'decrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(locks)));
  await chrome.storage.local.set({ [WALLET_KEY]: {
    version: 1, kdf: 'PBKDF2-SHA-256', iterations: PBKDF2_ITERATIONS,
    cipher: 'AES-256-GCM', salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)),
  } });
  await chrome.storage.local.remove(LOCKS_KEY);
  await chrome.storage.session.set({ [SESSION_KEY]: passphrase });
  cachedPassphrase = passphrase;
  cachedKey = key;
  return { migratedVaults: Object.keys(locks).length };
}

async function unlockWallet(message) {
  const passphrase = typeof message.passphrase === 'string' ? message.passphrase : '';
  const stored = await chrome.storage.local.get(WALLET_KEY);
  const config = stored[WALLET_KEY];
  if (!config) throw new Error('This wallet has not been set up yet. Create a password first.');
  const { key } = await decryptVaults(config, passphrase);
  await chrome.storage.session.set({ [SESSION_KEY]: passphrase });
  cachedPassphrase = passphrase;
  cachedKey = key;
  return { unlocked: true };
}

async function walletState() {
  const stored = await chrome.storage.local.get([WALLET_KEY, LOCKS_KEY]);
  if (!stored[WALLET_KEY]) return { initialized: false, hasLegacyVaults: Boolean(stored[LOCKS_KEY] && Object.keys(stored[LOCKS_KEY]).length) };
  try {
    const passphrase = await sessionPassphrase();
    const { key } = await decryptVaults(stored[WALLET_KEY], passphrase);
    cachedKey = key;
    return { initialized: true, unlocked: true };
  } catch {
    cachedPassphrase = null;
    cachedKey = null;
    await chrome.storage.session.remove(SESSION_KEY);
    return { initialized: true, unlocked: false };
  }
}

function updateLocks(mutator) {
  const task = lockWriteQueue.then(async () => {
    const locks = await readLocks();
    const result = await mutator(locks);
    await writeLocks(locks);
    return result;
  });
  lockWriteQueue = task.catch(() => {});
  return task;
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function createLock(message) {
  const entropy = crypto.getRandomValues(new Uint8Array(32));
  const core = await (corePromise ??= loadPqsbWasm());
  const generated = core.run({
    action: 'create-lock',
    level: Number(message.level),
    networkId: message.networkId,
    entropy: toHex(entropy),
  });
  const id = crypto.randomUUID();
  const label = typeof message.label === 'string' ? message.label.trim().slice(0, 40) : '';
  const metadata = {
    id,
    label: label || `PQSB · Level ${generated.level}`,
    address: generated.address,
    level: generated.level,
    networkId: generated.networkId,
    ownerUserId: typeof message.userId === 'string' ? message.userId : null,
    createdAt: new Date().toISOString(),
    spentBy: null,
  };
  await updateLocks((locks) => { locks[id] = { ...metadata, lock: generated.lock }; });
  return metadata;
}

async function getLocks() {
  return readLocks();
}

async function getLockInfo(message) {
  const lock = (await getLocks())[message.lockId];
  return {
    found: Boolean(lock?.address && lock?.lock),
    id: lock?.id,
    address: lock?.address,
    networkId: lock?.networkId,
  };
}

async function signSpend(message) {
  const locks = await getLocks();
  const lock = locks[message.lockId];
  if (!lock) throw new Error('PQSB lock was not found in this extension profile.');
  if (lock.spentBy || lock.lock?.spent_by) throw new Error('This PQSB lock is already marked as spent.');
  const changeLock = typeof message.changeLockId === 'string' ? locks[message.changeLockId] : null;
  if (!changeLock || !changeLock.address || !changeLock.lock) {
    throw new Error('The fresh PQSB change vault could not be found in this extension profile. Review the spend again to create it.');
  }
  if (changeLock.networkId !== lock.networkId || changeLock.spentBy || changeLock.lock?.spent_by) {
    throw new Error('The PQSB change vault is used or belongs to a different network. Review the spend again.');
  }
  if (message.changeDestination && message.changeDestination !== changeLock.address) {
    throw new Error('The change address does not match the saved PQSB change vault. Review the spend again.');
  }
  const core = await (corePromise ??= loadPqsbWasm());
  return core.run({
    action: 'sign-spend',
    lockData: lock,
    networkId: lock.networkId,
    fundingTxid: message.fundingTxid,
    fundingVout: Number(message.fundingVout),
    amountSats: Number(message.amountSats),
    recipientSats: Number(message.recipientSats),
    destination: message.destination,
    changeDestination: changeLock.address,
    txHex: message.txHex,
    startSequence: Number(message.startSequence || 1),
    startLocktime: Number(message.startLocktime || 500_000_000),
    maxTries: Number(message.maxTries || 25_000),
    maxFeeSats: Number(message.maxFeeSats || 20_000),
  });
}

async function markBroadcast(message) {
  return updateLocks((locks) => {
    const lock = locks[message.lockId];
    if (!lock) throw new Error('PQSB lock was not found in this extension profile.');
    if (lock.spentBy || lock.lock?.spent_by) throw new Error('This PQSB lock has already been marked as spent.');
    const txid = typeof message.txid === 'string' && /^[0-9a-f]{64}$/i.test(message.txid) ? message.txid.toLowerCase() : null;
    if (!txid) throw new Error('Invalid transaction ID.');
    lock.spentBy = txid;
    lock.spentAt = new Date().toISOString();
    lock.lock.spent_by = txid;
    return { lockId: lock.id, txid };
  });
}

async function updateLockState(message) {
  return updateLocks((locks) => {
    const lock = locks[message.lockId];
    if (!lock) throw new Error('PQSB vault was not found while updating its balance.');
    if (message.balance && typeof message.balance === 'object') lock.balance = message.balance;
    if (Array.isArray(message.confirmedUtxos)) lock.confirmedUtxos = message.confirmedUtxos;
    return { lockId: lock.id };
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const task = message?.type === 'pqsb:wallet-state'
    ? walletState()
    : message?.type === 'pqsb:create-wallet-password'
      ? createWalletPassword(message)
      : message?.type === 'pqsb:unlock-wallet'
        ? unlockWallet(message)
        : message?.type === 'pqsb:lock-wallet'
          ? (async () => { cachedPassphrase = null; cachedKey = null; await chrome.storage.session.remove(SESSION_KEY); return { locked: true }; })()
      : message?.type === 'pqsb:get-locks'
        ? getLocks().then((locks) => ({ locks }))
      : message?.type === 'pqsb:import-locks'
        ? updateLocks((locks) => {
          const addresses = new Set(Object.values(locks).map((lock) => `${lock.networkId}:${lock.address}`));
          let imported = 0;
          let skipped = 0;
          for (const original of Array.isArray(message.locks) ? message.locks : []) {
            if (!original || typeof original.id !== 'string' || typeof original.address !== 'string') { skipped += 1; continue; }
            if (addresses.has(`${original.networkId}:${original.address}`)) { skipped += 1; continue; }
            const record = structuredClone(original);
            if (locks[record.id]) record.id = crypto.randomUUID();
            locks[record.id] = record;
            addresses.add(`${record.networkId}:${record.address}`);
            imported += 1;
          }
          return { imported, skipped };
        })
      : message?.type === 'pqsb:build-script'
    ? (async () => ({ ... (await (corePromise ??= loadPqsbWasm())).run(message.request) }))()
    : message?.type === 'pqsb:create-lock'
      ? createLock(message)
      : message?.type === 'pqsb:sign-spend'
        ? signSpend(message)
      : message?.type === 'pqsb:get-lock-info'
        ? getLockInfo(message)
      : message?.type === 'pqsb:build-spend'
        ? (async () => ({ ... (await (corePromise ??= loadPqsbWasm())).run({ action: 'build-spend', ...message.request }) }))()
      : message?.type === 'pqsb:mark-broadcast'
        ? markBroadcast(message)
        : message?.type === 'pqsb:update-lock-state'
          ? updateLockState(message)
        : null;
  if (!task) return false;
  task
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : 'PQSB WASM request failed.' }));
  return true;
});
