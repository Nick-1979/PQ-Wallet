import { loadPqsbWasm } from './pqsb-wasm.js';
import { DERIVATION_VERSION, deriveVaultEntropy, keyringFormat, normalizeRecoveryPhrase, seedFromRecoveryPhrase } from './keyring.js';

let corePromise;
let lockWriteQueue = Promise.resolve();
let nextRecoveryRequestAt = 0;
const recoveryProviderCooldownUntil = new Map();
const recoveryProviderBackoffMs = new Map();
const LOCKS_KEY = 'pq-wallet-pqsb-locks-v1';
const WALLET_KEY = 'pq-wallet-encrypted-wallet-v1';
const SESSION_KEY = 'pq-wallet-unlock-session-v1';
const AUTO_LOCK_KEY = 'pq-wallet-auto-lock-v1';
const AUTO_LOCK_ALARM = 'pq-wallet-auto-lock';
const HISTORY_KEY = 'pq-wallet-transaction-history-v1';
const SNAPSHOT_KEY = 'pq-wallet-network-snapshots-v1';
const PBKDF2_ITERATIONS = 600_000;
const RECOVERY_NETWORK_KEY = 'pq-wallet-active-network-v1';
const RECOVERY_LEVEL_KEY = 'pq-wallet-default-pqsb-level-v1';
const RECOVERY_LEVELS = [64, 72, 80, 87, 88, 95];
const RECOVERY_NETWORKS = ['mainnet', 'testnet4'];
const RECOVERY_PROVIDERS = [
  {
    id: 'mempool',
    bases: {
      mainnet: 'https://mempool.space/api',
      testnet4: 'https://mempool.space/testnet4/api',
    },
  },
  {
    id: 'blockstream',
    bases: {
      mainnet: 'https://blockstream.info/api',
      testnet4: 'https://blockstream.info/testnet4/api',
    },
  },
];
const RECOVERY_SCAN_MAX_INDEX = 1000;
const RECOVERY_REQUEST_INTERVAL_MS = 500;
const RECOVERY_PROVIDER_BACKOFF_MS = 30_000;
const RECOVERY_PROVIDER_BACKOFF_MAX_MS = 5 * 60_000;
const RECOVERY_AUTO_BACKOFF_ROUNDS = 2;
let cachedPassphrase = null;
let cachedKey = null;

async function configureAutoLock(enabled, minutes) {
  const normalizedMinutes = [1, 5, 15, 30].includes(Number(minutes)) ? Number(minutes) : 5;
  const settings = { enabled: enabled !== false, minutes: normalizedMinutes };
  await chrome.storage.local.set({ [AUTO_LOCK_KEY]: settings });
  if (!settings.enabled) {
    if (chrome.alarms?.clear) await chrome.alarms.clear(AUTO_LOCK_ALARM);
    return settings;
  }
  const session = await chrome.storage.session.get(SESSION_KEY);
  if (chrome.alarms?.create && typeof session[SESSION_KEY] === 'string' && session[SESSION_KEY]) {
    await chrome.alarms.create(AUTO_LOCK_ALARM, { delayInMinutes: normalizedMinutes });
  }
  return settings;
}

async function touchWalletSession() {
  const stored = await chrome.storage.local.get(AUTO_LOCK_KEY);
  const settings = stored[AUTO_LOCK_KEY] || { enabled: true, minutes: 5 };
  if (settings.enabled === false) return { touched: false };
  const session = await chrome.storage.session.get(SESSION_KEY);
  if (chrome.alarms?.create && typeof session[SESSION_KEY] === 'string' && session[SESSION_KEY]) {
    await chrome.alarms.create(AUTO_LOCK_ALARM, { delayInMinutes: [1, 5, 15, 30].includes(Number(settings.minutes)) ? Number(settings.minutes) : 5 });
  }
  return { touched: Boolean(session[SESSION_KEY]) };
}

async function lockWalletSession(announce = false) {
  cachedPassphrase = null;
  cachedKey = null;
  await chrome.storage.session.remove(SESSION_KEY);
  if (chrome.alarms?.clear) await chrome.alarms.clear(AUTO_LOCK_ALARM);
  if (announce) chrome.runtime.sendMessage({ type: 'pqsb:wallet-auto-locked' }).catch(() => {});
  return { locked: true };
}

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === AUTO_LOCK_ALARM) lockWalletSession(true).catch(() => {});
});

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
  if (typeof session[SESSION_KEY] !== 'string' || !session[SESSION_KEY]) throw new Error('Unlock Poqum Wallet to continue.');
  cachedPassphrase = session[SESSION_KEY];
  return cachedPassphrase;
}

function parseWalletPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Encrypted wallet data is invalid. Restore from a backup.');
  }
  if (value.format === 'pq-wallet-keyring-v1') {
    if (!value.vaults || typeof value.vaults !== 'object' || Array.isArray(value.vaults)
      || (value.seed != null && !/^[0-9a-f]{128}$/i.test(value.seed))
      || (value.seed != null && Number(value.derivationVersion) !== 1)
      || (value.seed == null && Number(value.derivationVersion) !== 0)
      || !Number.isSafeInteger(Number(value.nextIndex)) || Number(value.nextIndex) < 0 || Number(value.nextIndex) >= 0x80000000) {
      throw new Error('Encrypted wallet keyring data is invalid. Restore from a backup.');
    }
    return value;
  }
  // Read wallets created before the deterministic keyring format was added.
  return { format: 'pq-wallet-keyring-v1', derivationVersion: 0, seed: null, nextIndex: 0, vaults: value };
}

async function decryptWallet(config, passphrase) {
  const key = await deriveWalletKey(passphrase, fromBase64(config.salt), ['encrypt', 'decrypt']);
  let plaintext;
  try {
    plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(config.iv) }, key, fromBase64(config.ciphertext));
  } catch {
    throw new Error('That password did not unlock this wallet. Try again.');
  }
  const wallet = parseWalletPayload(JSON.parse(new TextDecoder().decode(plaintext)));
  return { wallet, key };
}

async function readWallet() {
  const stored = await chrome.storage.local.get([WALLET_KEY, LOCKS_KEY]);
  const config = stored[WALLET_KEY];
  if (!config) {
    const vaults = stored[LOCKS_KEY] && typeof stored[LOCKS_KEY] === 'object' && !Array.isArray(stored[LOCKS_KEY]) ? stored[LOCKS_KEY] : {};
    return { format: 'pq-wallet-keyring-v1', derivationVersion: 0, seed: null, nextIndex: 0, vaults };
  }
  const passphrase = await sessionPassphrase();
  if (!cachedKey) {
    const unlocked = await decryptWallet(config, passphrase);
    cachedKey = unlocked.key;
    return unlocked.wallet;
  }
  try {
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(config.iv) }, cachedKey, fromBase64(config.ciphertext));
    return parseWalletPayload(JSON.parse(new TextDecoder().decode(plaintext)));
  } catch {
    cachedKey = null;
    const unlocked = await decryptWallet(config, passphrase);
    cachedKey = unlocked.key;
    return unlocked.wallet;
  }
}

async function writeWallet(wallet) {
  const stored = await chrome.storage.local.get(WALLET_KEY);
  const config = stored[WALLET_KEY];
  if (!config) throw new Error('Create a wallet password before saving vaults.');
  const passphrase = await sessionPassphrase();
  if (!cachedKey) cachedKey = (await decryptWallet(config, passphrase)).key;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(wallet));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cachedKey, plaintext);
  await chrome.storage.local.set({ [WALLET_KEY]: { ...config, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) } });
  await chrome.storage.local.remove(LOCKS_KEY);
}

async function readLocks() {
  return (await readWallet()).vaults;
}

async function createWalletPassword(message) {
  const passphrase = typeof message.passphrase === 'string' ? message.passphrase : '';
  if (passphrase.length < 8 || !/[a-z]/.test(passphrase) || !/[A-Z]/.test(passphrase) || !(/[0-9]/.test(passphrase) || /[^A-Za-z0-9]/.test(passphrase))) {
    throw new Error('Use 8+ characters with upper and lower case letters and a number or symbol.');
  }
  const stored = await chrome.storage.local.get([WALLET_KEY, LOCKS_KEY]);
  if (stored[WALLET_KEY]) throw new Error('A wallet password is already set. Unlock the wallet instead.');
  const onboardingPending = message.onboardingPending === true;
  const mnemonic = normalizeRecoveryPhrase(message.mnemonic);
  const seed = await seedFromRecoveryPhrase(mnemonic);
  const seedHex = toHex(seed);
  seed.fill(0);
  const locks = stored[LOCKS_KEY] && typeof stored[LOCKS_KEY] === 'object' && !Array.isArray(stored[LOCKS_KEY]) ? stored[LOCKS_KEY] : {};
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveWalletKey(passphrase, salt, ['encrypt', 'decrypt']);
  const wallet = keyringFormat(seedHex, locks, 0);
  wallet.onboardingComplete = !onboardingPending;
  if (onboardingPending) wallet.pendingMnemonic = mnemonic;
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(wallet)));
  await chrome.storage.local.set({ [WALLET_KEY]: {
    version: 1, kdf: 'PBKDF2-SHA-256', iterations: PBKDF2_ITERATIONS,
    cipher: 'AES-256-GCM', salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)),
  } });
  await chrome.storage.local.remove(LOCKS_KEY);
  await chrome.storage.session.set({ [SESSION_KEY]: passphrase });
  cachedPassphrase = passphrase;
  cachedKey = key;
  await touchWalletSession();
  return { migratedVaults: Object.keys(locks).length, hasKeyring: true };
}

async function attachRecoveryPhrase(message) {
  const seed = await seedFromRecoveryPhrase(message.mnemonic);
  const seedHex = toHex(seed);
  seed.fill(0);
  return updateWallet((wallet) => {
    if (wallet.seed) throw new Error('This wallet already has a recovery keyring.');
    wallet.seed = seedHex;
    wallet.derivationVersion = 1;
    wallet.nextIndex = 0;
    return { hasKeyring: true };
  });
}

async function unlockWallet(message) {
  const passphrase = typeof message.passphrase === 'string' ? message.passphrase : '';
  const stored = await chrome.storage.local.get(WALLET_KEY);
  const config = stored[WALLET_KEY];
  if (!config) throw new Error('This wallet has not been set up yet. Create a password first.');
  const { key } = await decryptWallet(config, passphrase);
  await chrome.storage.session.set({ [SESSION_KEY]: passphrase });
  cachedPassphrase = passphrase;
  cachedKey = key;
  await touchWalletSession();
  return { unlocked: true };
}

async function changeWalletPassword(message) {
  const currentPassphrase = typeof message.currentPassphrase === 'string' ? message.currentPassphrase : '';
  const newPassphrase = typeof message.newPassphrase === 'string' ? message.newPassphrase : '';
  if (newPassphrase.length < 8 || !/[a-z]/.test(newPassphrase) || !/[A-Z]/.test(newPassphrase)
    || !(/[0-9]/.test(newPassphrase) || /[^A-Za-z0-9]/.test(newPassphrase))) {
    throw new Error('Use 8+ characters with upper and lower case letters and a number or symbol.');
  }
  const task = lockWriteQueue.then(async () => {
    const stored = await chrome.storage.local.get(WALLET_KEY);
    if (!stored[WALLET_KEY]) throw new Error('This wallet has not been set up yet.');
    const { wallet } = await decryptWallet(stored[WALLET_KEY], currentPassphrase);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveWalletKey(newPassphrase, salt, ['encrypt', 'decrypt']);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(wallet)));
    await chrome.storage.local.set({ [WALLET_KEY]: {
      ...stored[WALLET_KEY], salt: toBase64(salt), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)),
    } });
    await chrome.storage.session.set({ [SESSION_KEY]: newPassphrase });
    cachedPassphrase = newPassphrase;
    cachedKey = key;
    await touchWalletSession();
    return { changed: true };
  });
  lockWriteQueue = task.catch(() => {});
  return task;
}

async function walletState() {
  const stored = await chrome.storage.local.get([WALLET_KEY, LOCKS_KEY]);
  if (!stored[WALLET_KEY]) return { initialized: false, hasLegacyVaults: Boolean(stored[LOCKS_KEY] && Object.keys(stored[LOCKS_KEY]).length) };
  try {
    const passphrase = await sessionPassphrase();
    const { wallet, key } = await decryptWallet(stored[WALLET_KEY], passphrase);
    cachedKey = key;
    return {
      initialized: true,
      unlocked: true,
      hasKeyring: Boolean(wallet.seed),
      derivationVersion: wallet.derivationVersion || 0,
      onboardingComplete: wallet.onboardingComplete !== false,
    };
  } catch {
    cachedPassphrase = null;
    cachedKey = null;
    await chrome.storage.session.remove(SESSION_KEY);
    return { initialized: true, unlocked: false };
  }
}

async function eraseWallet() {
  const task = lockWriteQueue.then(async () => {
    cachedPassphrase = null;
    cachedKey = null;
    await chrome.storage.local.remove([WALLET_KEY, LOCKS_KEY, HISTORY_KEY, SNAPSHOT_KEY]);
    await chrome.storage.session.remove(SESSION_KEY);
    return { erased: true };
  });
  lockWriteQueue = task.catch(() => {});
  return task;
}

async function getOnboardingPhrase() {
  const wallet = await readWallet();
  if (wallet.onboardingComplete !== false || typeof wallet.pendingMnemonic !== 'string') {
    throw new Error('No unfinished wallet setup was found.');
  }
  return { mnemonic: wallet.pendingMnemonic };
}

async function completeOnboarding() {
  return updateWallet((wallet) => {
    if (wallet.onboardingComplete === false && typeof wallet.pendingMnemonic !== 'string') {
      throw new Error('The saved recovery phrase is missing. Do not continue wallet setup.');
    }
    wallet.onboardingComplete = true;
    delete wallet.pendingMnemonic;
    return { onboardingComplete: true };
  });
}

function updateWallet(mutator) {
  const task = lockWriteQueue.then(async () => {
    const wallet = await readWallet();
    const result = await mutator(wallet);
    await writeWallet(wallet);
    return result;
  });
  lockWriteQueue = task.catch(() => {});
  return task;
}

function updateLocks(mutator) {
  return updateWallet((wallet) => mutator(wallet.vaults, wallet));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function createLock(message) {
  return updateWallet(async (wallet) => {
    if (!wallet.seed) throw new Error('This wallet has no recovery keyring. Create a new wallet with a recovery phrase to make PQSB vaults.');
    const index = wallet.nextIndex;
    if (index >= 0x7fffffff) throw new Error('This wallet has reached its PQSB vault derivation limit.');
    const level = Number(message.level);
    const networkId = message.networkId;
    const { entropy, path } = deriveVaultEntropy(wallet.seed, { networkId, level, index });
    const core = await (corePromise ??= loadPqsbWasm());
    const entropyHex = toHex(entropy);
    entropy.fill(0);
    const signatureVersion = 2;
    const generated = core.run({ action: 'create-lock', level, networkId, entropy: entropyHex, signatureVersion });
    wallet.nextIndex = index + 1;
    const id = crypto.randomUUID();
    const label = typeof message.label === 'string' ? message.label.trim().slice(0, 40) : '';
    const metadata = {
      id,
      label: label || `PQSB · Level ${generated.level}`,
      address: generated.address,
      level: generated.level,
      networkId: generated.networkId,
      ownerUserId: typeof message.userId === 'string' ? message.userId : null,
      derivationIndex: index,
      derivationVersion: wallet.derivationVersion,
      signatureVersion: generated.signatureVersion || signatureVersion,
      derivationPath: path,
      createdAt: new Date().toISOString(),
      spentBy: null,
    };
    wallet.vaults[id] = { ...metadata, lock: generated.lock };
    return metadata;
  });
}

function retryAfterMilliseconds(response) {
  const value = response.headers.get('Retry-After');
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(value || '');
  return Number.isFinite(date) && date > Date.now() ? date - Date.now() : RECOVERY_PROVIDER_BACKOFF_MS;
}

async function waitForRecoveryRequestSlot() {
  const now = Date.now();
  const wait = Math.max(0, nextRecoveryRequestAt - now);
  nextRecoveryRequestAt = now + wait + RECOVERY_REQUEST_INTERVAL_MS;
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
}

function cooldownRecoveryProvider(providerId, retryAfterMs) {
  const previous = recoveryProviderBackoffMs.get(providerId) || RECOVERY_PROVIDER_BACKOFF_MS;
  const cooldown = Math.max(retryAfterMs || 0, previous);
  recoveryProviderBackoffMs.set(providerId, Math.min(RECOVERY_PROVIDER_BACKOFF_MAX_MS, cooldown * 2));
  recoveryProviderCooldownUntil.set(providerId, Date.now() + cooldown);
}

async function fetchAddressHistory(provider, networkId, address) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(`${provider.bases[networkId]}/address/${encodeURIComponent(address)}`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status === 429) {
      const error = new Error('Provider rate limited the request.');
      error.retryAfterMs = retryAfterMilliseconds(response);
      throw error;
    }
    if (!response.ok) {
      const error = new Error(`Address history request failed (HTTP ${response.status}).`);
      error.retryAfterMs = response.status === 429 || response.status >= 500
        ? retryAfterMilliseconds(response)
        : RECOVERY_PROVIDER_BACKOFF_MS;
      throw error;
    }
    const details = await response.json();
    const chainCount = Number(details?.chain_stats?.tx_count);
    const mempoolCount = Number(details?.mempool_stats?.tx_count);
    if (!Number.isFinite(chainCount) || !Number.isFinite(mempoolCount) || chainCount < 0 || mempoolCount < 0) {
      const error = new Error('Address history response was invalid.');
      error.retryAfterMs = RECOVERY_PROVIDER_BACKOFF_MS;
      throw error;
    }
    return chainCount + mempoolCount > 0;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error('Address history request timed out.');
      timeoutError.retryAfterMs = RECOVERY_PROVIDER_BACKOFF_MS;
      throw timeoutError;
    }
    if (error instanceof TypeError && !error.retryAfterMs) error.retryAfterMs = RECOVERY_PROVIDER_BACKOFF_MS;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function checkAddressHistory(networkId, address) {
  let backoffRounds = 0;
  let lastError = null;
  while (backoffRounds <= RECOVERY_AUTO_BACKOFF_ROUNDS) {
    let earliestCooldown = Number.POSITIVE_INFINITY;
    for (const provider of RECOVERY_PROVIDERS) {
      const cooldownUntil = recoveryProviderCooldownUntil.get(provider.id) || 0;
      if (cooldownUntil > Date.now()) {
        earliestCooldown = Math.min(earliestCooldown, cooldownUntil);
        continue;
      }

      await waitForRecoveryRequestSlot();
      try {
        const used = await fetchAddressHistory(provider, networkId, address);
        recoveryProviderCooldownUntil.delete(provider.id);
        recoveryProviderBackoffMs.delete(provider.id);
        return used;
      } catch (error) {
        lastError = error;
        cooldownRecoveryProvider(provider.id, error?.retryAfterMs || RECOVERY_PROVIDER_BACKOFF_MS);
        earliestCooldown = Math.min(earliestCooldown, recoveryProviderCooldownUntil.get(provider.id));
      }
    }

    if (!Number.isFinite(earliestCooldown) || backoffRounds >= RECOVERY_AUTO_BACKOFF_ROUNDS) break;
    const wait = Math.max(0, earliestCooldown - Date.now());
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    backoffRounds += 1;
  }

  const detail = lastError?.message ? ` Last issue: ${lastError.message}` : '';
  throw new Error(`Both address-history providers are temporarily unavailable. Recovery backed off and retried automatically; retry the search shortly.${detail}`);
}

async function mapWithLimit(items, limit, callback) {
  const results = Array(items.length);
  let next = 0;
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failure) {
      const index = next++;
      try {
        results[index] = await callback(items[index], index);
      } catch (error) {
        failure ??= error;
      }
    }
  }));
  if (failure) throw failure;
  return results;
}

async function scanRecoveryIndex(message) {
  const index = Number(message.index);
  if (!Number.isSafeInteger(index) || index < 0 || index >= RECOVERY_SCAN_MAX_INDEX) throw new Error('Recovery search reached its safe index limit. Import a backup file to recover older vaults.');
  const wallet = await readWallet();
  if (!wallet.seed) throw new Error('This wallet keyring is missing. Import a Poqum Wallet backup to restore existing vaults.');
  const stored = await chrome.storage.local.get([RECOVERY_NETWORK_KEY, RECOVERY_LEVEL_KEY]);
  const preferredNetwork = RECOVERY_NETWORKS.includes(stored[RECOVERY_NETWORK_KEY]) ? stored[RECOVERY_NETWORK_KEY] : 'testnet4';
  const preferredLevel = RECOVERY_LEVELS.includes(Number(stored[RECOVERY_LEVEL_KEY])) ? Number(stored[RECOVERY_LEVEL_KEY]) : 72;
  const networks = [preferredNetwork, ...RECOVERY_NETWORKS.filter((network) => network !== preferredNetwork)];
  const levels = [preferredLevel, ...RECOVERY_LEVELS.filter((level) => level !== preferredLevel)];
  const core = await (corePromise ??= loadPqsbWasm());
  async function createRecoveryCandidates(signatureVersion) {
    const candidates = [];
    for (const networkId of networks) {
      for (const level of levels) {
        const { entropy, path } = deriveVaultEntropy(wallet.seed, { networkId, level, index });
        const entropyHex = toHex(entropy);
        entropy.fill(0);
        const generated = core.run({ action: 'create-lock', level, networkId, entropy: entropyHex, signatureVersion });
        candidates.push({ networkId, level, path, signatureVersion, generated });
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return candidates;
  }

  async function findUsedCandidate(candidates) {
    const used = await mapWithLimit(candidates, 2, async (candidate) => ({
      candidate,
      used: await checkAddressHistory(candidate.networkId, candidate.generated.address),
    }));
    return used.find((item) => item.used)?.candidate || null;
  }
  const match = await findUsedCandidate(await createRecoveryCandidates(2))
    || await findUsedCandidate(await createRecoveryCandidates(1));
  if (match) {
    const record = {
      id: crypto.randomUUID(),
      label: `PQSB vault · Level ${match.generated.level}`,
      address: match.generated.address,
      level: match.generated.level,
      networkId: match.generated.networkId,
      ownerUserId: null,
      derivationIndex: index,
      derivationVersion: DERIVATION_VERSION,
      signatureVersion: match.signatureVersion,
      derivationPath: match.path,
      createdAt: new Date().toISOString(),
      spentBy: null,
      lock: match.generated.lock,
    };
    await updateWallet((current) => {
      if (!current.seed) throw new Error('The wallet keyring changed during account search.');
      const existing = Object.values(current.vaults).find((lock) => lock.derivationPath === record.derivationPath
        && Number(lock.signatureVersion || lock.lock?.signatureVersion || 1) === record.signatureVersion);
      if (!existing) current.vaults[record.id] = record;
      current.nextIndex = Math.max(Number(current.nextIndex) || 0, index + 1);
      return true;
    });
  }
  const current = await readWallet();
  const foundIndexes = [...new Set(Object.values(current.vaults)
    .filter((lock) => Number.isSafeInteger(Number(lock.derivationIndex)) && lock.derivationPath)
    .map((lock) => Number(lock.derivationIndex)))].sort((a, b) => a - b);
  return { index, used: Boolean(match), foundIndexes, foundCount: foundIndexes.length };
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
  const inputs = message.inputs;
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 16) {
    throw new Error('A PQSB spend must use between 1 and 16 vault inputs.');
  }
  const inputIndex = Number(message.inputIndex);
  if (!Number.isSafeInteger(inputIndex) || inputIndex < 0 || inputIndex >= inputs.length) {
    throw new Error('The selected PQSB vault input is invalid.');
  }
  const seenLockIds = new Set();
  const seenOutpoints = new Set();
  const fundingOutputs = [];
  let networkId = null;
  for (const input of inputs) {
    if (!input || typeof input.lockId !== 'string' || seenLockIds.has(input.lockId)) {
      throw new Error('A PQSB spend must use a different vault for each input.');
    }
    seenLockIds.add(input.lockId);
    const lock = locks[input.lockId];
    if (!lock?.address || !lock.lock) throw new Error('A selected PQSB vault was not found in this extension profile.');
    if (lock.spentBy || lock.lock?.spent_by) throw new Error('One of the selected PQSB vaults is already marked as spent.');
    if (!['mainnet', 'testnet4'].includes(lock.networkId)) throw new Error('A selected PQSB vault has an unsupported Bitcoin network.');
    if (!networkId) networkId = lock.networkId;
    if (lock.networkId !== networkId) throw new Error('All PQSB vault inputs must use the same Bitcoin network.');
    if (typeof input.txid !== 'string' || !/^[0-9a-f]{64}$/i.test(input.txid)) {
      throw new Error('A selected funding transaction ID is invalid.');
    }
    const vout = Number(input.vout);
    const amountSats = Number(input.amountSats);
    if (!Number.isSafeInteger(vout) || vout < 0 || vout > 0xffff_ffff
      || !Number.isSafeInteger(amountSats) || amountSats <= 0 || amountSats > 2_100_000_000_000_000) {
      throw new Error('A selected PQSB funding output is invalid.');
    }
    const outpoint = `${input.txid.toLowerCase()}:${vout}`;
    if (seenOutpoints.has(outpoint)) throw new Error('The same Bitcoin funding output cannot be selected more than once.');
    seenOutpoints.add(outpoint);
    fundingOutputs.push({ txid: input.txid.toLowerCase(), vout, amountSats });
  }
  if (inputs.length > 1 && inputs.some((input) => {
    const lock = locks[input.lockId];
    return Number(lock?.signatureVersion || lock?.lock?.signatureVersion || 1) !== 2
      || Number(lock?.lock?.sighashType || 1) !== 0x81;
  })) {
    throw new Error('These older PQSB vaults can only be spent one at a time.');
  }
  const selectedInput = inputs[inputIndex];
  if (selectedInput.lockId !== message.lockId) throw new Error('The selected PQSB signer does not match the transaction input.');
  const lock = locks[selectedInput.lockId];
  const changeLock = typeof message.changeLockId === 'string' ? locks[message.changeLockId] : null;
  if (!changeLock || !changeLock.address || !changeLock.lock) {
    throw new Error('The fresh PQSB change vault could not be found in this extension profile. Review the spend again to create it.');
  }
  if (changeLock.networkId !== networkId || seenLockIds.has(changeLock.id) || changeLock.spentBy || changeLock.lock?.spent_by) {
    throw new Error('The PQSB change vault is used or belongs to a different network. Review the spend again.');
  }
  if (message.changeDestination && message.changeDestination !== changeLock.address) {
    throw new Error('The change address does not match the saved PQSB change vault. Review the spend again.');
  }
  const core = await (corePromise ??= loadPqsbWasm());
  return core.run({
    action: 'sign-spend',
    lockData: lock,
    networkId,
    fundingOutputs,
    inputIndex,
    amountSats: Number(selectedInput.amountSats),
    recipientSats: Number(message.recipientSats),
    feeSats: Number(message.feeSats),
    destination: message.destination,
    changeDestination: changeLock.address,
    txHex: message.txHex,
    startSequence: Number(message.startSequence || 1),
    startLocktime: Number(message.startLocktime),
    maxTries: Number(message.maxTries || 25_000),
    maxFeeSats: Number(message.maxFeeSats || 20_000),
  });
}

async function markBroadcast(message) {
  return updateLocks((locks) => {
    const lockIds = Array.isArray(message.lockIds) ? message.lockIds : [message.lockId];
    if (lockIds.length < 1 || lockIds.length > 16 || new Set(lockIds).size !== lockIds.length
      || lockIds.some((id) => typeof id !== 'string')) {
      throw new Error('Invalid list of spent PQSB vaults.');
    }
    const txid = typeof message.txid === 'string' && /^[0-9a-f]{64}$/i.test(message.txid) ? message.txid.toLowerCase() : null;
    if (!txid) throw new Error('Invalid transaction ID.');
    const selected = lockIds.map((id) => locks[id]);
    if (selected.some((lock) => !lock)) throw new Error('A spent PQSB vault was not found in this extension profile.');
    if (selected.some((lock) => lock.spentBy || lock.lock?.spent_by)) {
      throw new Error('One of these PQSB vaults has already been marked as spent.');
    }
    const spentAt = new Date().toISOString();
    for (const lock of selected) {
      lock.spentBy = txid;
      lock.spentAt = spentAt;
      lock.lock.spent_by = txid;
    }
    return { lockIds: selected.map((lock) => lock.id), txid };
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
      : message?.type === 'pqsb:get-onboarding-phrase'
        ? getOnboardingPhrase()
      : message?.type === 'pqsb:complete-onboarding'
        ? completeOnboarding()
      : message?.type === 'pqsb:attach-recovery-phrase'
        ? attachRecoveryPhrase(message)
      : message?.type === 'pqsb:unlock-wallet'
        ? unlockWallet(message)
      : message?.type === 'pqsb:change-wallet-password'
        ? changeWalletPassword(message)
      : message?.type === 'pqsb:get-auto-lock-settings'
        ? chrome.storage.local.get(AUTO_LOCK_KEY).then((stored) => ({ enabled: stored[AUTO_LOCK_KEY]?.enabled !== false, minutes: [1, 5, 15, 30].includes(Number(stored[AUTO_LOCK_KEY]?.minutes)) ? Number(stored[AUTO_LOCK_KEY].minutes) : 5 }))
      : message?.type === 'pqsb:set-auto-lock-settings'
        ? configureAutoLock(message.enabled, message.minutes)
      : message?.type === 'pqsb:touch-wallet-session'
        ? touchWalletSession()
        : message?.type === 'pqsb:lock-wallet'
          ? lockWalletSession()
      : message?.type === 'pqsb:erase-wallet'
        ? eraseWallet()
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
      : message?.type === 'pqsb:scan-recovery-index'
        ? scanRecoveryIndex(message)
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
