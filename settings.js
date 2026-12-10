const LEVEL_KEY = 'pq-wallet-default-pqsb-level-v1';
const NETWORK_KEY = 'pq-wallet-active-network-v1';
const HISTORY_KEY = 'pq-wallet-transaction-history-v1';
const SNAPSHOT_KEY = 'pq-wallet-network-snapshots-v1';
const BACKUP_FORMAT = 'pq-wallet-encrypted-backup';
const PAYLOAD_FORMAT = 'pq-wallet-backup-payload';
const BACKUP_VERSION = 1;
const PBKDF2_ITERATIONS = 600_000;
const SUPPORTED_LEVELS = [64, 72, 80, 87, 88, 95];
const SUPPORTED_NETWORKS = ['mainnet', 'testnet4'];
const BACKUP_NETWORKS = [...SUPPORTED_NETWORKS, 'testnet'];
const select = document.getElementById('default-level');
const levelStatus = document.getElementById('save-status');
const backupStatus = document.getElementById('backup-status');
let currentFilter = 'all';

function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (typeof value !== 'string' || value.length > 70_000_000) throw new Error('Backup file contains invalid encrypted data.');
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function setBackupStatus(message, kind = '') {
  backupStatus.textContent = message;
  backupStatus.className = kind;
}

function vaultState(lock) {
  if (lock.spentBy || lock.lock?.spent_by) return 'spent';
  if (Number(lock.balance?.confirmed || 0) + Number(lock.balance?.unconfirmed || 0) > 0) return 'funded';
  return 'fresh';
}

function sendWorker(message) { return chrome.runtime.sendMessage(message); }

function renderVaults() {
  sendWorker({ type: 'pqsb:get-locks' }).then((result) => {
    if (!result?.ok) throw new Error(result?.error || 'Could not load encrypted vault records.');
    const records = result.locks && typeof result.locks === 'object' && !Array.isArray(result.locks)
      ? Object.values(result.locks) : [];
    const filtered = records.filter((lock) => currentFilter === 'all' || vaultState(lock) === currentFilter)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const container = document.getElementById('settings-vault-list');
    container.replaceChildren();
    document.getElementById('settings-vault-empty').hidden = filtered.length > 0;
    for (const lock of filtered) {
      const card = document.createElement('article');
      card.className = 'settings-vault-card';
      const heading = document.createElement('div');
      heading.className = 'settings-vault-heading';
      const title = document.createElement('strong');
      title.textContent = lock.label || `PQSB vault · Level ${lock.level}`;
      const state = document.createElement('span');
      const stateName = vaultState(lock);
      state.className = `vault-state ${stateName}`;
      state.textContent = stateName.toUpperCase();
      heading.append(title, state);
      const network = document.createElement('p');
      network.className = 'vault-network';
      const networkLabel = lock.networkId === 'testnet' ? 'Testnet 3 · deprecated' : ({
        mainnet: 'Mainnet', testnet4: 'Testnet 4',
      })[lock.networkId] || 'Unknown network';
      network.textContent = `${networkLabel} · ${lock.level || '?'} PQSB`;
      const explorerBase = ({
        mainnet: 'https://mempool.space/address/',
        testnet4: 'https://mempool.space/testnet4/address/',
      })[lock.networkId];
      const address = document.createElement(explorerBase ? 'a' : 'span');
      address.className = 'settings-vault-address';
      if (explorerBase) {
        address.href = explorerBase + encodeURIComponent(lock.address || '');
        address.target = '_blank';
        address.rel = 'noopener noreferrer';
      }
      address.textContent = lock.address || 'Address unavailable';
      const details = document.createElement('div');
      details.className = 'vault-amount';
      details.textContent = `${Number(lock.balance?.confirmed || 0).toLocaleString()} sats confirmed · ${Number(lock.balance?.unconfirmed || 0).toLocaleString()} sats unconfirmed`;
      card.append(heading, network, address, details);
      if (lock.networkId === 'testnet') {
        const notice = document.createElement('p');
        notice.className = 'description';
        notice.textContent = 'Legacy vault retained from this wallet or a backup. This extension no longer refreshes or spends on Testnet 3.';
        card.append(notice);
      }
      container.append(card);
    }
  }).catch((error) => {
    setBackupStatus(error instanceof Error ? error.message : 'Could not load vaults.', 'error');
  });
}

async function deriveEncryptionKey(passphrase, salt, usages) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

async function createBackup() {
  const passphrase = document.getElementById('backup-passphrase').value;
  const confirmation = document.getElementById('backup-confirm').value;
  if (passphrase.length < 12) throw new Error('Use a backup passphrase with at least 12 characters.');
  if (passphrase !== confirmation) throw new Error('The passphrases do not match.');
  const [vaultResult, stored] = await Promise.all([
    sendWorker({ type: 'pqsb:get-locks' }),
    chrome.storage.local.get([LEVEL_KEY, NETWORK_KEY, HISTORY_KEY, SNAPSHOT_KEY]),
  ]);
  if (!vaultResult?.ok) throw new Error(vaultResult?.error || 'Unlock the wallet before creating a backup.');
  const payload = {
    format: PAYLOAD_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    locks: vaultResult.locks && typeof vaultResult.locks === 'object' ? vaultResult.locks : {},
    settings: {
      defaultLevel: SUPPORTED_LEVELS.includes(Number(stored[LEVEL_KEY])) ? Number(stored[LEVEL_KEY]) : 72,
      networkId: SUPPORTED_NETWORKS.includes(stored[NETWORK_KEY]) ? stored[NETWORK_KEY] : 'testnet4',
    },
    history: stored[HISTORY_KEY] && typeof stored[HISTORY_KEY] === 'object' ? stored[HISTORY_KEY] : {},
    snapshots: stored[SNAPSHOT_KEY] && typeof stored[SNAPSHOT_KEY] === 'object' ? stored[SNAPSHOT_KEY] : {},
  };
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveEncryptionKey(passphrase, salt, ['encrypt']);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  const backup = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt: bytesToBase64(salt) },
    cipher: { name: 'AES-GCM', iv: bytesToBase64(iv) },
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `pq-wallet-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  document.getElementById('backup-passphrase').value = '';
  document.getElementById('backup-confirm').value = '';
  setBackupStatus('Encrypted backup downloaded. Store the file and passphrase separately.', 'success');
}

function validatePayload(payload) {
  if (!payload || payload.format !== PAYLOAD_FORMAT || payload.version !== BACKUP_VERSION
    || !payload.locks || typeof payload.locks !== 'object' || Array.isArray(payload.locks)) {
    throw new Error('This file is not a supported Poqum Wallet backup.');
  }
  const records = Object.values(payload.locks);
  if (records.length > 10_000) throw new Error('Backup contains too many vault records.');
  const ids = new Set();
  for (const lock of records) {
    if (!lock || typeof lock !== 'object' || typeof lock.id !== 'string' || !lock.id
      || typeof lock.address !== 'string' || !/^(bc1q|tb1q)[a-z0-9]{20,}$/i.test(lock.address)
      || !BACKUP_NETWORKS.includes(lock.networkId) || !SUPPORTED_LEVELS.includes(Number(lock.level))
      || !lock.lock || typeof lock.lock !== 'object' || Array.isArray(lock.lock)) {
      throw new Error('Backup contains an invalid vault record.');
    }
    if (ids.has(lock.id)) throw new Error('Backup contains duplicate vault IDs.');
    ids.add(lock.id);
  }
  if (payload.settings && (!SUPPORTED_LEVELS.includes(Number(payload.settings.defaultLevel))
    || !BACKUP_NETWORKS.includes(payload.settings.networkId))) {
    throw new Error('Backup contains invalid wallet settings.');
  }
  return records;
}

async function importBackup() {
  const file = document.getElementById('backup-file').files?.[0];
  const passphrase = document.getElementById('import-passphrase').value;
  if (!file) throw new Error('Choose a Poqum Wallet backup file first.');
  if (!passphrase) throw new Error('Enter the backup passphrase.');
  if (file.size > 50 * 1024 * 1024) throw new Error('Backup file is too large to import.');
  const backup = JSON.parse(await file.text());
  if (!backup || backup.format !== BACKUP_FORMAT || backup.version !== BACKUP_VERSION
    || backup.kdf?.name !== 'PBKDF2' || backup.kdf?.hash !== 'SHA-256'
    || backup.cipher?.name !== 'AES-GCM') throw new Error('This file is not a supported encrypted Poqum Wallet backup.');
  const iterations = Number(backup.kdf.iterations);
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 1_000_000) throw new Error('Backup uses an unsupported key-derivation setting.');
  const salt = base64ToBytes(backup.kdf.salt);
  const iv = base64ToBytes(backup.cipher.iv);
  if (salt.length !== 16 || iv.length !== 12) throw new Error('Backup encryption data is invalid.');
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
  );
  let plaintext;
  try {
    plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, base64ToBytes(backup.ciphertext));
  } catch {
    throw new Error('Could not decrypt this backup. Check the passphrase and file.');
  }
  const payload = JSON.parse(new TextDecoder().decode(plaintext));
  const incoming = validatePayload(payload);
  const [vaultResult, stored] = await Promise.all([
    sendWorker({ type: 'pqsb:get-locks' }),
    chrome.storage.local.get([LEVEL_KEY, NETWORK_KEY, HISTORY_KEY, SNAPSHOT_KEY]),
  ]);
  if (!vaultResult?.ok) throw new Error(vaultResult?.error || 'Unlock the wallet before importing a backup.');
  const merged = await sendWorker({ type: 'pqsb:import-locks', locks: incoming });
  if (!merged?.ok) throw new Error(merged?.error || 'Could not encrypt imported vaults.');
  const imported = Number(merged.imported || 0);
  const skipped = Number(merged.skipped || 0);
  const updates = {};
  if (payload.settings) {
    updates[LEVEL_KEY] = Number(payload.settings.defaultLevel);
    updates[NETWORK_KEY] = SUPPORTED_NETWORKS.includes(payload.settings.networkId) ? payload.settings.networkId : 'testnet4';
    select.value = String(payload.settings.defaultLevel);
  }
  const existingHistory = stored[HISTORY_KEY] && typeof stored[HISTORY_KEY] === 'object' ? stored[HISTORY_KEY] : {};
  if (payload.history && typeof payload.history === 'object' && !Array.isArray(payload.history)) {
    updates[HISTORY_KEY] = { ...payload.history, ...existingHistory };
  }
  const existingSnapshots = stored[SNAPSHOT_KEY] && typeof stored[SNAPSHOT_KEY] === 'object' ? stored[SNAPSHOT_KEY] : {};
  if (payload.snapshots && typeof payload.snapshots === 'object' && !Array.isArray(payload.snapshots)) {
    updates[SNAPSHOT_KEY] = { ...payload.snapshots, ...existingSnapshots };
  }
  await chrome.storage.local.set(updates);
  document.getElementById('import-passphrase').value = '';
  document.getElementById('backup-file').value = '';
  await renderVaults();
  setBackupStatus(`Imported ${imported} vault${imported === 1 ? '' : 's'}; skipped ${skipped} address${skipped === 1 ? '' : 'es'} already in this profile.`, 'success');
}

async function initialize() {
  const wallet = await sendWorker({ type: 'pqsb:wallet-state' });
  if (!wallet?.ok) throw new Error(wallet?.error || 'Could not check wallet security.');
  if (!wallet.initialized || !wallet.unlocked) {
    window.location.replace(chrome.runtime.getURL('popup.html'));
    return;
  }
  const stored = await chrome.storage.local.get(LEVEL_KEY);
  const saved = Number(stored[LEVEL_KEY]);
  select.value = String(SUPPORTED_LEVELS.includes(saved) ? saved : 72);
  renderVaults();
}

document.getElementById('save-settings').addEventListener('click', async () => {
  const level = Number(select.value);
  if (!SUPPORTED_LEVELS.includes(level)) {
    levelStatus.textContent = 'Choose a supported PQSB level.';
    levelStatus.className = 'error';
    return;
  }
  try {
    await chrome.storage.local.set({ [LEVEL_KEY]: level });
    levelStatus.textContent = `New vaults will use level ${level}.`;
    levelStatus.className = 'success';
  } catch (error) {
    levelStatus.textContent = error instanceof Error ? error.message : 'Could not save settings.';
    levelStatus.className = 'error';
  }
});

document.getElementById('create-backup').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  setBackupStatus('Encrypting vault keys…');
  try { await createBackup(); }
  catch (error) { setBackupStatus(error instanceof Error ? error.message : 'Could not create backup.', 'error'); }
  finally { button.disabled = false; }
});

document.getElementById('import-backup').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  setBackupStatus('Decrypting and validating backup…');
  try { await importBackup(); }
  catch (error) { setBackupStatus(error instanceof Error ? error.message : 'Could not import backup.', 'error'); }
  finally { button.disabled = false; }
});

document.querySelectorAll('[data-filter]').forEach((button) => button.addEventListener('click', () => {
  currentFilter = button.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach((item) => item.classList.toggle('active', item === button));
  renderVaults();
}));

const target = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
if (target) {
  if (target instanceof HTMLDetailsElement) target.open = true;
  requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
}

initialize().catch((error) => {
  levelStatus.textContent = error instanceof Error ? error.message : 'Could not load settings.';
  levelStatus.className = 'error';
});
