if (new URLSearchParams(location.search).has('fullscreen')) document.body.classList.add('tabbed');

const NETWORK_KEY = 'pq-wallet-active-network-v1';
const LEVEL_KEY = 'pq-wallet-default-pqsb-level-v1';
const HISTORY_KEY = 'pq-wallet-transaction-history-v1';
const SNAPSHOT_KEY = 'pq-wallet-network-snapshots-v1';
const SUPPORTED_LEVELS = [64, 72, 80, 87, 88, 95];
const explorerBases = {
  mainnet: 'https://mempool.space/address/',
  testnet4: 'https://mempool.space/testnet4/address/',
};
const explorerTxBases = {
  mainnet: 'https://mempool.space/tx/',
  testnet4: 'https://mempool.space/testnet4/tx/',
};
const apiBases = {
  mainnet: 'https://mempool.space/api',
  testnet4: 'https://mempool.space/testnet4/api',
};
const networkNames = { mainnet: 'Bitcoin Mainnet', testnet4: 'Testnet 4' };
const byId = (id) => document.getElementById(id);
const sats = (value) => `${Number(value || 0).toLocaleString()} sats`;
let activeNetworkId = 'testnet4';
let allLocks = [];
let currentLocks = [];
let currentSpend = null;
let defaultLevel = 72;
let activity = [];
let networkSnapshots = {};
let storageWriteQueue = Promise.resolve();
let balanceHidden = false;
let balanceInSats = false;
let sendStage = 'recipient';
let sendFeeEstimateSats = 1_100;
let sendFeeEstimateReady = false;
let sendFeeEstimateRequestId = 0;
let receiveCopyResetTimer = null;
let refreshGeneration = 0;
let onboardingMnemonic = '';
let attachingRecoveryPhrase = false;

function showView(view) {
  byId('security-view').hidden = true;
  for (const id of ['home-view', 'receive-view', 'send-view']) byId(id).hidden = id !== `${view}-view`;
  byId(`${view}-view`).scrollTop = 0;
}

function showSecurity(mode) {
  byId('security-view').hidden = false;
  byId('security-loading').hidden = true;
  byId('password-setup').hidden = mode !== 'setup';
  byId('seed-setup').hidden = mode !== 'seed';
  byId('password-unlock').hidden = mode !== 'unlock';
  byId('password-success').hidden = mode !== 'success';
  for (const id of ['home-view', 'receive-view', 'send-view']) byId(id).hidden = true;
}

function sendMessage(message) { return chrome.runtime.sendMessage(message); }
function parseSats(value) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const amount = BigInt(text);
  if (amount <= 0n || amount > 2_100_000_000_000_000n) return null;
  return Number(amount);
}
function coinAmount(satoshi, networkId) { return `${(Number(satoshi) / 100_000_000).toFixed(8)} ${coinUnit(networkId)}`; }
function setRecipientButtonState(hasAddress) {
  const button = byId('paste-destination');
  button.classList.toggle('is-clear', hasAddress);
  button.setAttribute('aria-label', hasAddress ? 'Clear address' : 'Paste address');
  button.title = hasAddress ? 'Clear address' : 'Paste address';
  button.innerHTML = hasAddress
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="4" width="12" height="16" rx="2"/><path d="M16 4V3a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h2"/></svg>';
}
function renderReceiveCopyButton(copied = false) {
  const button = byId('copy-receive');
  button.classList.toggle('is-copied', copied);
  button.setAttribute('aria-label', copied ? 'Address copied' : 'Copy address');
  button.title = copied ? 'Address copied' : 'Copy address';
  button.innerHTML = copied
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg><span>Copied</span>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg><span>Copy address</span>';
}
async function fetchJsonWithTimeout(url, timeoutMs = 30_000, purpose = 'the request') {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`Mempool.space returned HTTP ${response.status}.`);
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Mempool.space timed out while checking ${purpose} after ${Math.round(timeoutMs / 1_000)} seconds. Try again or check your connection.`);
    }
    if (error instanceof TypeError) {
      throw new Error(`Could not reach Mempool.space while checking ${purpose}. Check your connection and try again.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timeout); resolve(value); },
      (error) => { clearTimeout(timeout); reject(error); },
    );
  });
}
function showBalanceStatus(message, success = false) {
  const status = byId('balance-status');
  status.textContent = message;
  status.className = `balance-status${success ? ' ok' : ''}`;
}
function setRefreshIndicator(state) {
  const dot = document.querySelector('.network-select .network-dot');
  if (!dot) return;
  dot.classList.toggle('is-refreshing', state === 'refreshing');
  dot.classList.toggle('is-refreshed', state === 'refreshed');
}
function setSendStatus(message, success = false, warning = false) {
  const inSearch = sendStage === 'search';
  if (sendStage === 'signed' && success) {
    byId('signed-description').textContent = message;
    return;
  }
  if (sendStage === 'broadcast' && success) {
    byId('sent-description').textContent = message;
    return;
  }
  const status = byId(inSearch ? 'send-status' : 'send-error');
  if (status.id === 'send-error') {
    byId('send-error-text').textContent = message;
    let warningIcon = byId('send-warning-icon');
    if (!warningIcon) {
      warningIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      warningIcon.id = 'send-warning-icon';
      warningIcon.setAttribute('viewBox', '0 0 24 24');
      warningIcon.setAttribute('aria-hidden', 'true');
      warningIcon.innerHTML = '<path d="M10.3 3.9 1.8 19a1.8 1.8 0 0 0 1.6 2.7h17.2a1.8 1.8 0 0 0 1.6-2.7l-8.5-15.1a1.9 1.9 0 0 0-3.4 0Z"/><path d="M12 9v5m0 3h.01"/>';
      status.prepend(warningIcon);
    }
    warningIcon.hidden = !warning;
  } else {
    status.textContent = message;
    status.className = 'signing-tries';
  }
  if (!inSearch) status.className = `flow-status${success ? ' ok' : ''}${warning ? ' warning' : ''}`;
}
function renderTryCounter(value) {
  const display = byId('tries-display');
  const accessible = byId('tries-accessible');
  const currentValue = Math.max(0, Math.floor(Number(value) || 0));
  const formatted = currentValue.toLocaleString('en-US');
  const oldValue = Math.max(0, Math.floor(Number(display.dataset.value || 0)));
  const digitCount = formatted.replace(/\D/g, '').length;
  const oldDigits = String(oldValue).padStart(digitCount, '0');
  let digitIndex = 0;
  display.replaceChildren();
  for (const character of formatted) {
    if (character === ',') {
      const comma = document.createElement('span');
      comma.className = 'tries-comma';
      comma.textContent = ',';
      display.append(comma);
      continue;
    }
    const previousDigit = Number(oldDigits[digitIndex] || 0);
    const nextDigit = Number(character);
    const wheel = document.createElement('span');
    wheel.className = 'tries-digit-window';
    const reel = document.createElement('span');
    reel.className = 'tries-digit-reel';
    for (let cycle = 0; cycle < 3; cycle += 1) {
      for (let digit = 0; digit < 10; digit += 1) {
        const cell = document.createElement('span');
        cell.textContent = String(digit);
        reel.append(cell);
      }
    }
    const start = 10 + previousDigit;
    const roll = (nextDigit - previousDigit + 10) % 10;
    reel.style.transform = `translateY(-${start}em)`;
    wheel.append(reel);
    display.append(wheel);
    requestAnimationFrame(() => { reel.style.transform = `translateY(-${start + roll}em)`; });
    digitIndex += 1;
  }
  display.dataset.value = String(currentValue);
  accessible.textContent = `${formatted} tries…`;
}
function coinUnit(networkId = activeNetworkId) { return networkId === 'mainnet' ? 'BTC' : 'tBTC'; }
function compactAddress(address) { return address.length > 30 ? `${address.slice(0, 13)}…${address.slice(-10)}` : address; }
function displayAddress(address) { return address.length > 24 ? `${address.slice(0, 10)}…${address.slice(-8)}` : address; }
function isConfirmedStatus(status) { return status?.confirmed === true || Number(status?.block_height) > 0; }
function transactionSortTime(tx) { return tx.confirmed ? Number(tx.blockTime || 0) * 1_000 : Number(tx.firstSeen || 0); }
function availableReceiveLock(locks) {
  return locks.find((lock) => !lock.spentBy && !lock.lock?.spent_by
    && Number(lock.balance?.confirmed || 0) + Number(lock.balance?.unconfirmed || 0) === 0);
}

function persistNetworkState(locks, networkId, history = undefined) {
  const networkLocks = Object.values(locks).filter((lock) => lock.networkId === networkId);
  const confirmed = networkLocks.reduce((sum, lock) => sum + Number(lock.balance?.confirmed || 0), 0);
  const unconfirmed = networkLocks.reduce((sum, lock) => sum + Number(lock.balance?.unconfirmed || 0), 0);
  const previous = networkSnapshots[networkId] || {};
  const checkedAt = networkLocks.map((lock) => lock.balance?.checkedAt).filter(Boolean).sort().at(-1) || previous.checkedAt || new Date().toISOString();
  networkSnapshots[networkId] = {
    ...previous,
    confirmed,
    unconfirmed,
    total: confirmed + unconfirmed,
    checkedAt,
    ...(Array.isArray(history) ? { history: history.slice(0, 10) } : {}),
  };
  storageWriteQueue = storageWriteQueue.catch(() => {}).then(() => chrome.storage.local.set({
    [SNAPSHOT_KEY]: networkSnapshots,
  }));
  return storageWriteQueue;
}

function renderBalance() {
  const snapshot = networkSnapshots[activeNetworkId];
  const allLocksChecked = currentLocks.length > 0 && currentLocks.every((lock) => lock.balance?.checkedAt);
  const confirmed = !allLocksChecked && Number.isFinite(Number(snapshot?.confirmed))
    ? Number(snapshot.confirmed)
    : currentLocks.reduce((sum, lock) => sum + Number(lock.balance?.confirmed || 0), 0);
  const pending = !allLocksChecked && Number.isFinite(Number(snapshot?.unconfirmed))
    ? Number(snapshot.unconfirmed)
    : currentLocks.reduce((sum, lock) => sum + Number(lock.balance?.unconfirmed || 0), 0);
  const total = confirmed + pending;
  byId('total-balance').textContent = balanceHidden
    ? '••••••••'
    : balanceInSats ? Number(total).toLocaleString() : (total / 100_000_000).toFixed(8);
  byId('coin-unit').textContent = balanceInSats ? 'sats' : coinUnit();
  byId('coin-unit').setAttribute('aria-label', balanceInSats ? 'Show balance in BTC' : 'Show balance in satoshis');
  byId('pending-total').textContent = balanceHidden ? '•••••• sats' : sats(pending);
  byId('balance-details').hidden = pending <= 0;
  byId('balance-progress').hidden = pending <= 0;
  byId('confirmed-progress').style.width = total > 0 ? `${(confirmed / total) * 100}%` : '0%';
  byId('pending-progress').style.width = total > 0 ? `${(pending / total) * 100}%` : '0%';
  byId('visibility-toggle').setAttribute('aria-label', balanceHidden ? 'Show balance' : 'Hide balance');
  byId('visibility-toggle').title = balanceHidden ? 'Show balance' : 'Hide balance';
  byId('visibility-icon').innerHTML = balanceHidden
    ? '<path d="m3 3 18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7c1.6 0 3-.4 4.3-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'
    : '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>';

  const checked = currentLocks.filter((lock) => lock.balance?.checkedAt);
  if (!currentLocks.length && !snapshot?.checkedAt) showBalanceStatus('Create a vault to get a receive address.');
  else if (!checked.length && !snapshot?.checkedAt) showBalanceStatus('Balance has not been checked yet.');
  else if (!allLocksChecked && snapshot?.checkedAt) showBalanceStatus('Showing saved balance while refreshing.');
  else showBalanceStatus('');
}

function renderHistory() {
  const list = byId('history-list');
  list.replaceChildren();
  const pendingBalance = currentLocks.reduce((sum, lock) => sum + Number(lock.balance?.unconfirmed || 0), 0);
  const hasPendingReceive = activity.some((tx) => !tx.confirmed && tx.direction === 'received');
  byId('history-empty').hidden = activity.length > 0 || pendingBalance !== 0;
  if (pendingBalance !== 0 && !hasPendingReceive) {
    const item = document.createElement('article');
    const direction = pendingBalance > 0 ? 'received' : 'sent';
    item.className = `history-item pending-balance ${direction}`;
    item.title = 'Aggregate unconfirmed balance across your vaults';
    const icon = document.createElement('div');
    icon.className = 'history-icon';
    icon.innerHTML = direction === 'received'
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 7 7 17M16 17H7V8"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9"/></svg>';
    const content = document.createElement('div');
    content.className = 'history-content';
    const title = document.createElement('strong');
    title.textContent = direction === 'received' ? 'Received' : 'Sent';
    content.append(title);
    const amountBox = document.createElement('div');
    amountBox.className = 'history-value';
    const amount = document.createElement('span');
    amount.className = 'history-amount';
    amount.textContent = `${pendingBalance > 0 ? '+' : '−'}${sats(Math.abs(pendingBalance))}`;
    const state = document.createElement('span');
    state.className = 'history-state pending';
    state.setAttribute('aria-label', 'Unconfirmed');
    const clock = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    clock.setAttribute('viewBox', '0 0 24 24');
    clock.setAttribute('aria-hidden', 'true');
    clock.innerHTML = '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';
    const label = document.createElement('span');
    label.textContent = 'Unconfirmed';
    state.append(clock, label);
    amountBox.append(amount, state);
    item.append(icon, content, amountBox);
    list.append(item);
  }
  for (const tx of activity.slice(0, 10)) {
    const direction = tx.direction || (Number(tx.netSats) < 0 ? 'sent' : 'received');
    const amountSats = Number.isSafeInteger(tx.amountSats) ? tx.amountSats : Math.abs(Number(tx.netSats || 0));
    const item = document.createElement('article');
    item.className = `history-item ${direction}${tx.confirmed ? ' confirmed' : ''}`;
    const icon = document.createElement('div');
    icon.className = 'history-icon';
    icon.innerHTML = direction === 'sent'
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9"/></svg>'
      : direction === 'moved'
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h11l-3-3M17 17H6l3 3"/><path d="M18 7a7 7 0 0 1 1 9M6 17a7 7 0 0 1-1-9"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 7 7 17M16 17H7V8"/></svg>';
    const content = document.createElement('div');
    content.className = 'history-content';
    const title = document.createElement('strong');
    title.textContent = direction === 'sent' ? 'Sent' : direction === 'moved' ? 'Moved between vaults' : 'Received';
    const link = document.createElement('a');
    link.href = `${explorerTxBases[activeNetworkId]}${encodeURIComponent(tx.txid)}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = compactAddress(tx.txid);
    content.append(title, link);
    const amountBox = document.createElement('div');
    amountBox.className = 'history-value';
    const amount = document.createElement('span');
    amount.className = 'history-amount';
    amount.textContent = balanceHidden
      ? '•••••• sats'
      : `${direction === 'received' ? '+' : direction === 'sent' ? '−' : ''}${sats(amountSats)}`;
    const state = document.createElement('span');
    state.className = 'history-state';
    if (tx.confirmed) {
      state.textContent = new Date(tx.blockTime * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } else {
      state.classList.add('pending');
      state.setAttribute('aria-label', 'Unconfirmed');
      const clock = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      clock.setAttribute('viewBox', '0 0 24 24');
      clock.setAttribute('aria-hidden', 'true');
      clock.innerHTML = '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';
      const label = document.createElement('span');
      label.textContent = 'Unconfirmed';
      state.append(clock, label);
    }
    amountBox.append(amount, state);
    item.append(icon, content, amountBox);
    list.append(item);
  }
}

function renderVaults() {
  currentLocks = allLocks.filter((lock) => lock.networkId === activeNetworkId);
  renderHistory();
  renderBalance();
}

async function loadLocks() {
  const [lockResult, stored] = await Promise.all([
    sendMessage({ type: 'pqsb:get-locks' }),
    chrome.storage.local.get([HISTORY_KEY, SNAPSHOT_KEY]),
  ]);
  if (!lockResult?.ok) throw new Error(lockResult?.error || 'Could not unlock vault records.');
  const saved = lockResult.locks && typeof lockResult.locks === 'object' && !Array.isArray(lockResult.locks) ? lockResult.locks : {};
  allLocks = Object.values(saved).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  networkSnapshots = stored[SNAPSHOT_KEY] && typeof stored[SNAPSHOT_KEY] === 'object' && !Array.isArray(stored[SNAPSHOT_KEY]) ? stored[SNAPSHOT_KEY] : {};
  const savedHistory = stored[HISTORY_KEY] && typeof stored[HISTORY_KEY] === 'object' ? stored[HISTORY_KEY] : {};
  const cachedHistory = networkSnapshots[activeNetworkId]?.history;
  activity = (Array.isArray(cachedHistory) ? cachedHistory : Array.isArray(savedHistory[activeNetworkId]) ? savedHistory[activeNetworkId] : []).slice(0, 10);
  renderVaults();
  return allLocks;
}

async function refreshBalances() {
  const historyNetworkId = activeNetworkId;
  const requestId = ++refreshGeneration;
  setRefreshIndicator('refreshing');
  try {
    const lockResult = await sendMessage({ type: 'pqsb:get-locks' });
    if (!lockResult?.ok) throw new Error(lockResult?.error || 'Could not unlock vault records.');
    const locks = lockResult.locks && typeof lockResult.locks === 'object' ? lockResult.locks : {};
    const lockList = Object.values(locks);
    const results = await Promise.allSettled(lockList.map(async (lock) => {
      const base = apiBases[lock.networkId];
      if (!base) throw new Error(`Unsupported network for ${lock.address}.`);
      const addressResponse = await fetch(`${base}/address/${encodeURIComponent(lock.address)}`, { cache: 'no-store' });
      if (!addressResponse.ok) throw new Error(`Mempool.space returned HTTP ${addressResponse.status}.`);
      const stats = await addressResponse.json();
      const confirmed = (stats.chain_stats?.funded_txo_sum || 0) - (stats.chain_stats?.spent_txo_sum || 0);
      const unconfirmed = (stats.mempool_stats?.funded_txo_sum || 0) - (stats.mempool_stats?.spent_txo_sum || 0);
      lock.balance = { confirmed, unconfirmed, checkedAt: new Date().toISOString() };
      const balanceSaved = await sendMessage({ type: 'pqsb:update-lock-state', lockId: lock.id, balance: lock.balance });
      if (!balanceSaved?.ok) throw new Error(balanceSaved?.error || 'Could not save refreshed vault balance.');
      await persistNetworkState(locks, lock.networkId);
      try {
        const utxoResponse = await fetch(`${base}/address/${encodeURIComponent(lock.address)}/utxo`, { cache: 'no-store' });
        if (utxoResponse.ok) {
          const utxos = await utxoResponse.json();
          lock.confirmedUtxos = Array.isArray(utxos) ? utxos.filter((utxo) => utxo.status?.confirmed && Number.isSafeInteger(utxo.value) && utxo.value > 0) : [];
          const utxosSaved = await sendMessage({ type: 'pqsb:update-lock-state', lockId: lock.id, confirmedUtxos: lock.confirmedUtxos });
          if (!utxosSaved?.ok) throw new Error(utxosSaved?.error || 'Could not save refreshed vault outputs.');
          await persistNetworkState(locks, lock.networkId);
        }
      } catch {
        // A UTXO lookup failure must not discard a successfully refreshed balance.
      }
      let txs = null;
      let historyError = false;
      if (lock.networkId === historyNetworkId) {
        const addressPath = `${base}/address/${encodeURIComponent(lock.address)}`;
        const loadTransactions = async (path) => {
          const response = await fetch(`${addressPath}/${path}`, { cache: 'no-store' });
          if (!response.ok) throw new Error(`Mempool.space returned HTTP ${response.status}.`);
          return response.json();
        };
        const [chainResult, mempoolResult] = await Promise.allSettled([
          loadTransactions('txs'),
          loadTransactions('txs/mempool'),
        ]);
        const chainTxs = chainResult.status === 'fulfilled' && Array.isArray(chainResult.value) ? chainResult.value : [];
        const mempoolTxs = mempoolResult.status === 'fulfilled' && Array.isArray(mempoolResult.value) ? mempoolResult.value : [];
        historyError = chainResult.status === 'rejected' || mempoolResult.status === 'rejected';
        txs = [...new Map([...chainTxs, ...mempoolTxs].filter((tx) => tx?.txid).map((tx) => [tx.txid, tx])).values()];
      }
      return { lock, txs, historyError };
    }));
    const failed = results.filter((result) => result.status === 'rejected').length;
    const selectedNetworkFailures = results.filter((result, index) => lockList[index].networkId === historyNetworkId && result.status === 'rejected').length;
    const relevantResults = results.filter((result) => result.status === 'fulfilled' && result.value.lock.networkId === historyNetworkId);
    {
      const historyData = await chrome.storage.local.get(HISTORY_KEY);
      const savedHistory = historyData[HISTORY_KEY] && typeof historyData[HISTORY_KEY] === 'object' ? historyData[HISTORY_KEY] : {};
      const snapshotHistory = networkSnapshots[historyNetworkId]?.history;
      const storedHistory = savedHistory[historyNetworkId];
      const previousHistory = [...new Map([
        ...(Array.isArray(storedHistory) ? storedHistory : []),
        ...(Array.isArray(snapshotHistory) ? snapshotHistory : []),
      ].filter((tx) => tx?.txid).map((tx) => [tx.txid, tx])).values()];
      const previousByTxid = new Map(previousHistory.map((tx) => [tx.txid, tx]));
      const byTxid = new Map();
      const ownedAddresses = new Set(lockList.filter((lock) => lock.networkId === historyNetworkId).map((lock) => lock.address));
      for (const result of relevantResults) {
        const { lock, txs } = result.value;
        for (const tx of Array.isArray(txs) ? txs : []) {
          const entry = byTxid.get(tx.txid) || {
            txid: tx.txid, receivedSats: 0, spentSats: 0,
            externalOutputSats: (tx.vout || []).reduce((sum, output) => sum + (!ownedAddresses.has(output.scriptpubkey_address) ? Number(output.value || 0) : 0), 0),
            confirmed: isConfirmedStatus(tx.status), blockTime: Number(tx.status?.block_time || 0),
          };
          if (isConfirmedStatus(tx.status)) {
            entry.confirmed = true;
            entry.blockTime = Math.max(entry.blockTime, Number(tx.status?.block_time || 0));
          }
          const received = (tx.vout || []).reduce((sum, output) => sum + (output.scriptpubkey_address === lock.address ? Number(output.value || 0) : 0), 0);
          const spent = (tx.vin || []).reduce((sum, input) => sum + (input.prevout?.scriptpubkey_address === lock.address ? Number(input.prevout.value || 0) : 0), 0);
          entry.receivedSats += received;
          entry.spentSats += spent;
          byTxid.set(tx.txid, entry);
        }
      }
      const freshActivity = [...byTxid.values()].map((tx) => ({
        txid: tx.txid,
        direction: tx.spentSats > 0 ? tx.externalOutputSats > 0 ? 'sent' : 'moved' : 'received',
        amountSats: tx.spentSats > 0 && tx.externalOutputSats > 0 ? tx.externalOutputSats : tx.receivedSats,
        netSats: tx.receivedSats - tx.spentSats,
        confirmed: tx.confirmed,
        blockTime: tx.blockTime,
        firstSeen: previousByTxid.get(tx.txid)?.firstSeen || (tx.confirmed ? 0 : Date.now()),
      })).filter((tx) => tx.txid && Number.isSafeInteger(tx.amountSats));
      const mergedHistory = new Map(freshActivity.map((tx) => [tx.txid, tx]));
      for (const tx of Array.isArray(previousHistory) ? previousHistory : []) {
        if (!mergedHistory.has(tx.txid)) mergedHistory.set(tx.txid, {
          ...tx,
          firstSeen: tx.firstSeen || (tx.confirmed ? 0 : Date.now()),
        });
      }
      const missingPending = [...mergedHistory.values()].filter((tx) => !tx.confirmed && !byTxid.has(tx.txid)).slice(0, 10);
      await Promise.allSettled(missingPending.map(async (tx) => {
        const status = await fetchJsonWithTimeout(`${apiBases[historyNetworkId]}/tx/${encodeURIComponent(tx.txid)}/status`, 7_000, 'cached transaction status');
        if (isConfirmedStatus(status)) {
          tx.confirmed = true;
          tx.blockTime = Number(status.block_time || 0);
        }
      }));
      activity = [...mergedHistory.values()]
        .sort((a, b) => transactionSortTime(b) - transactionSortTime(a))
        .slice(0, 10);
      savedHistory[historyNetworkId] = activity;
      await chrome.storage.local.set({ [HISTORY_KEY]: savedHistory });
    }
    await persistNetworkState(locks, historyNetworkId, activity);
    await loadLocks();
    if (requestId === refreshGeneration && activeNetworkId === historyNetworkId) {
      setRefreshIndicator(selectedNetworkFailures === 0 ? 'refreshed' : 'idle');
    }
    if (failed) showBalanceStatus(`${failed} lookup(s) failed; stored balances are kept.`);
  } catch (error) {
    if (requestId === refreshGeneration && activeNetworkId === historyNetworkId) setRefreshIndicator('idle');
    showBalanceStatus(error instanceof Error ? error.message : 'Could not refresh balances.');
  }
}

async function createVault({ reveal = true } = {}) {
  const button = byId('create');
  button.disabled = true;
  button.textContent = 'Creating vault…';
  byId('create-status').textContent = 'Generating fresh PQSB signing keys…';
  try {
    const stored = await chrome.storage.local.get(LEVEL_KEY);
    const candidateLevel = Number(stored[LEVEL_KEY]);
    const level = SUPPORTED_LEVELS.includes(candidateLevel) ? candidateLevel : defaultLevel;
    const result = await sendMessage({
      type: 'pqsb:create-lock', level, networkId: activeNetworkId,
      label: `PQSB vault · Level ${level}`,
    });
    if (!result?.ok) throw new Error(result?.error || 'Could not create the vault.');
    await loadLocks();
    byId('create-dialog').close();
    if (reveal) showReceive(result);
    else showBalanceStatus('New vault address created.', true);
    return result;
  } catch (error) {
    byId('create-status').textContent = error instanceof Error ? error.message : 'Could not create the vault.';
    throw error;
  } finally {
    button.disabled = false;
    button.textContent = 'Create vault address';
  }
}

function showReceive(lock) {
  byId('receive-network-pill').textContent = networkNames[lock.networkId];
  byId('receive-network-name').textContent = networkNames[lock.networkId];
  byId('receive-subtitle').textContent = `Scan or copy to receive ${coinUnit(lock.networkId)} · PQSB ${lock.level}`;
  const addressNode = byId('receive-address');
  addressNode.dataset.address = lock.address;
  addressNode.replaceChildren();
  const groups = lock.address.match(/.{1,4}/g) || [lock.address];
  for (let i = 0; i < groups.length; i += 4) {
    if (i) addressNode.append(document.createElement('br'));
    groups.slice(i, i + 4).forEach((group, offset) => {
      const index = i + offset;
      if (index) addressNode.append(document.createTextNode(' '));
      const chunk = document.createElement('span');
      chunk.textContent = group;
      if (index === 0) chunk.className = 'address-prefix';
      if (index === groups.length - 1) chunk.className = 'address-suffix';
      addressNode.append(chunk);
    });
  }
  byId('receive-explorer').href = `${explorerBases[lock.networkId]}${encodeURIComponent(lock.address)}`;
  byId('receive-status').textContent = '';
  byId('share-sheet').hidden = true;
  clearTimeout(receiveCopyResetTimer);
  renderReceiveCopyButton();
  const qrCanvas = byId('receive-qr');
  QRCode.toCanvas(qrCanvas, lock.address, {
    width: 176, margin: 1, errorCorrectionLevel: 'H',
    color: { dark: '#0b0b14', light: '#ffffff' },
  }).then(() => {
    const context = qrCanvas.getContext('2d');
    const badge = 38;
    const left = (qrCanvas.width - badge) / 2;
    context.fillStyle = '#ffffff';
    context.beginPath();
    context.roundRect(left, left, badge, badge, 10);
    context.fill();
    const mark = new Image();
    mark.onload = () => context.drawImage(mark, left + 6, left + 6, badge - 12, badge - 12);
    mark.src = chrome.runtime.getURL('icons/pq-owl-mark.svg');
  }).catch(() => { byId('receive-status').textContent = 'Could not generate the address QR code. You can still copy the address.'; });
  showView('receive');
}

async function receive() {
  const reusable = availableReceiveLock(currentLocks);
  if (reusable) return showReceive(reusable);
  const created = await createVault({ reveal: false });
  showReceive(created);
}

function openCreate() {
  byId('create-network').textContent = networkNames[activeNetworkId];
  byId('create-level').textContent = `New vaults use PQSB level ${defaultLevel}.`;
  byId('create-status').textContent = '';
  byId('create-dialog').showModal();
}

function setStage(stage) {
  sendStage = stage;
  if (stage === 'signed' && byId('send-error').classList.contains('warning')) {
    byId('send-error-text').textContent = '';
    byId('send-warning-icon').hidden = true;
    byId('send-error').className = 'flow-status';
  }
  const steps = { recipient: 1, amount: 2, review: 3, search: 4, signed: 4, broadcast: 4 };
  const step = steps[stage] || 1;
  byId('send-step-label').textContent = stage === 'broadcast' ? 'Complete' : `Step ${step} of 4`;
  byId('send-view').dataset.step = String(step);
  byId('send-view').dataset.stage = stage;
  byId('send-back').hidden = stage === 'search' || stage === 'broadcast';
  byId('send-back').setAttribute('aria-label', stage === 'recipient' ? 'Back to wallet' : 'Back to previous send step');
  byId('send-recipient-section').hidden = stage !== 'recipient';
  byId('send-amount-panel').hidden = stage !== 'amount';
  byId('continue-recipient').hidden = stage !== 'recipient';
  byId('preview-spend').hidden = stage !== 'amount';
  byId('send-summary').hidden = stage !== 'review';
  byId('sign-spend').hidden = stage !== 'review';
  byId('broadcast-spend').hidden = stage !== 'signed';
  byId('done-send').hidden = stage !== 'broadcast';
  byId('signed-result').hidden = stage !== 'signed';
  byId('sent-result').hidden = stage !== 'broadcast';
  byId('signing-progress').hidden = stage !== 'search';
  if (stage === 'search') renderTryCounter(currentSpend?.tries || 0);
  byId('send-error').hidden = stage === 'search';
  byId('cancel-spend').hidden = !['search', 'signed'].includes(stage);
}

function chooseSpendSource(amountSats = null, preferredLockId = null) {
  const funded = currentLocks
    .filter((lock) => Number(lock.balance?.confirmed || 0) > 0 && !lock.spentBy && !lock.lock?.spent_by)
    .sort((a, b) => Number(a.balance.confirmed) - Number(b.balance.confirmed));
  const required = sendFeeEstimateSats + 546 + (amountSats || 1);
  const fitting = funded.filter((lock) => Number(lock.balance.confirmed) >= required);
  const preferred = preferredLockId && fitting.find((lock) => lock.id === preferredLockId);
  const lock = preferred || fitting[0] || funded.at(-1) || null;
  if (currentSpend && lock) currentSpend.lock = lock;
  return { lock, canCover: Boolean(lock && Number(lock.balance.confirmed) >= required) };
}

function getSingleVaultSpendLimit() {
  return currentLocks
    .filter((lock) => Number(lock.balance?.confirmed || 0) > 0 && !lock.spentBy && !lock.lock?.spent_by)
    .reduce((max, lock) => Math.max(max, Number(lock.balance.confirmed) - sendFeeEstimateSats - 546), 0);
}

function renderAmountStep() {
  const amountValue = parseSats(byId('send-amount').value);
  const { lock, canCover } = chooseSpendSource(amountValue);
  if (currentSpend && lock) currentSpend.sourceCanCover = canCover;
  const confirmed = Number(lock?.balance?.confirmed || 0);
  const amount = amountValue || 0;
  const amountInput = byId('send-amount');
  amountInput.style.width = `${Math.min(260, Math.max(70, (amountInput.value || amountInput.placeholder).length * 24))}px`;
  byId('recipient-preview').textContent = compactAddress(byId('destination').value.trim());
  const totalConfirmed = currentLocks
    .filter((item) => Number(item.balance?.confirmed || 0) > 0 && !item.spentBy && !item.lock?.spent_by)
    .reduce((total, item) => total + Number(item.balance.confirmed), 0);
  byId('amount-available').textContent = `${totalConfirmed.toLocaleString()} sats confirmed across vaults`;
  byId('amount-source-limit').textContent = `Max send from one vault: ${Math.max(0, getSingleVaultSpendLimit()).toLocaleString()} sats`;
  byId('amount-btc-equivalent').textContent = `≈ ${(amount / 100_000_000).toFixed(8)} ${coinUnit(lock?.networkId)}`;
  byId('send-fee-preview').textContent = sendFeeEstimateReady ? `${sendFeeEstimateSats.toLocaleString()} sats` : 'Checking…';
  const maxAmount = getSingleVaultSpendLimit();
  document.querySelectorAll('[data-amount]').forEach((button) => {
    const raw = button.dataset.amount;
    const value = raw === 'max' ? maxAmount : Number(raw);
    button.disabled = raw === 'max' ? !sendFeeEstimateReady || maxAmount <= 0 : value > maxAmount;
    button.classList.toggle('is-selected', amount > 0 && value === amount);
  });
  const fits = sendFeeEstimateReady && amount > 0 && amount + sendFeeEstimateSats + 546 <= confirmed;
  byId('preview-spend').disabled = !fits;
}

async function loadSendFeeEstimate(spend = currentSpend) {
  if (!spend) return;
  const requestId = ++sendFeeEstimateRequestId;
  sendFeeEstimateReady = false;
  byId('send-fee-preview').textContent = 'Checking…';
  byId('retry-fee').hidden = true;
  renderAmountStep();
  try {
    const network = spend.lock.networkId;
    const fees = await fetchJsonWithTimeout(`${apiBases[network]}/v1/fees/recommended`, 15_000, 'the current fee estimate');
    if (requestId !== sendFeeEstimateRequestId || currentSpend !== spend || sendStage !== 'amount') return;
    const feeRate = Math.max(1, Number(fees.halfHourFee || fees.hourFee || 1));
    sendFeeEstimateSats = Math.max(1_000, Math.ceil(feeRate * 1_150));
    if (sendFeeEstimateSats > 20_000) throw new Error(`Current estimated fee is ${sats(sendFeeEstimateSats)}, above the 20,000 sat limit.`);
    sendFeeEstimateReady = true;
    setSendStatus('');
    renderAmountStep();
  } catch (error) {
    if (requestId !== sendFeeEstimateRequestId || currentSpend !== spend || sendStage !== 'amount') return;
    byId('send-fee-preview').textContent = 'Unavailable';
    byId('retry-fee').hidden = false;
    setSendStatus(error instanceof Error ? error.message : 'Could not check the current fee.');
  }
}

function openSend(preferredLockId = null) {
  sendFeeEstimateRequestId += 1;
  sendFeeEstimateSats = 1_100;
  sendFeeEstimateReady = false;
  const { lock: selected, canCover } = chooseSpendSource(null, preferredLockId);
  currentSpend = selected ? { lock: selected, cursor: { sequence: 1, locktime: 500_000_000 }, tries: 0, sourceCanCover: canCover } : null;
  byId('send-network').textContent = networkNames[activeNetworkId];
  byId('recipient-helper').textContent = `Enter a ${networkNames[activeNetworkId]} SegWit address.`;
  byId('destination').value = '';
  byId('send-amount').value = '';
  byId('amount-validation').textContent = '';
  byId('amount-validation').hidden = true;
  byId('destination-validation').textContent = '';
  byId('destination-validation').hidden = true;
  byId('destination-validation').className = 'address-validation';
  setRecipientButtonState(false);
  byId('send-summary').replaceChildren();
  byId('signed-txid').textContent = '';
  setStage('recipient');
  byId('continue-recipient').disabled = !selected || !canCover;
  setSendStatus(!selected
    ? 'No confirmed vault balance is available on this network. Receive funds and refresh first.'
    : !canCover ? 'No funded vault can cover the estimated fee and a fresh change output.' : '');
  showView('send');
}

byId('receive-back').addEventListener('click', () => { byId('share-sheet').hidden = true; showView('home'); });
byId('send-back').addEventListener('click', () => {
  if (sendStage === 'recipient') showView('home');
  else if (sendStage === 'amount') { setSendStatus(''); setStage('recipient'); }
  else if (sendStage === 'review') { setSendStatus(''); setStage('amount'); }
  else if (sendStage === 'signed') setStage('review');
});
byId('share-receive').addEventListener('click', () => { byId('share-sheet').hidden = false; });
byId('share-overlay').addEventListener('click', () => { byId('share-sheet').hidden = true; });
byId('share-close').addEventListener('click', () => { byId('share-sheet').hidden = true; });
byId('save-qr').addEventListener('click', () => {
  const link = document.createElement('a');
  link.download = 'pq-wallet-receive-qr.png';
  link.href = byId('receive-qr').toDataURL('image/png');
  link.click();
  byId('share-sheet').hidden = true;
});
byId('copy-payment-link').addEventListener('click', async () => {
  await navigator.clipboard.writeText(`bitcoin:${byId('receive-address').dataset.address}`);
  byId('receive-status').textContent = 'Payment link copied.';
  byId('share-sheet').hidden = true;
});
byId('paste-destination').addEventListener('click', async () => {
  const destination = byId('destination');
  if (destination.value.trim()) {
    destination.value = '';
    destination.dispatchEvent(new Event('input', { bubbles: true }));
    destination.focus();
    setSendStatus('');
    return;
  }
  try {
    const granted = await chrome.permissions.request({ permissions: ['clipboardRead'] });
    if (!granted) throw new Error('Clipboard permission was not granted.');
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) {
      destination.focus();
      setSendStatus('Clipboard is empty. Paste the address with ⌘V or Ctrl+V.');
      return;
    }
    destination.value = text;
    destination.dispatchEvent(new Event('input', { bubbles: true }));
    destination.focus();
  } catch {
    destination.focus();
    const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘V' : 'Ctrl+V';
    setSendStatus(`Paste the address with ${shortcut}.`);
  }
});
byId('destination').addEventListener('input', () => {
  const value = byId('destination').value.trim();
  const validation = byId('destination-validation');
  setRecipientButtonState(Boolean(value));
  if (!value) {
    validation.textContent = '';
    validation.className = 'address-validation';
    validation.hidden = true;
    return;
  }
  const network = activeNetworkId === 'mainnet' ? /^(bc1|[13])/i : /^(tb1|[mn2])/i;
  const valid = network.test(value) && value.length >= 26 && value.length <= 90;
  let icon = byId('destination-validation-icon');
  if (!icon) {
    icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.id = 'destination-validation-icon';
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    validation.prepend(icon);
  }
  let message = validation.querySelector('span');
  if (!message) {
    message = document.createElement('span');
    validation.append(message);
  }
  icon.hidden = false;
  icon.innerHTML = valid
    ? '<path d="m5 12 4 4L19 6"/>'
    : '<path d="M12 3 2 21h20L12 3Z"/><path d="M12 9v5m0 3h.01"/>';
  message.textContent = valid
    ? `Valid ${networkNames[activeNetworkId]} address format.`
    : `That doesn’t look like a ${networkNames[activeNetworkId]} address (${activeNetworkId === 'mainnet' ? 'bc1…, 1…, or 3…' : 'tb1…'}).`;
  validation.className = `address-validation ${valid ? 'valid' : 'invalid'}`;
  validation.hidden = false;
  byId('continue-recipient').disabled = !valid || !currentSpend || !currentSpend.sourceCanCover;
});
byId('continue-recipient').addEventListener('click', async () => {
  if (!currentSpend) return;
  const destination = byId('destination').value.trim();
  const network = currentSpend.lock.networkId;
  const addressPrefix = network === 'mainnet' ? /^(bc1|[13])/i : /^(tb1|[mn2])/i;
  if (!addressPrefix.test(destination) || destination.length < 26 || destination.length > 90) {
    setSendStatus('Enter a valid address for the selected Bitcoin network.');
    return;
  }
  setSendStatus('');
  const spend = currentSpend;
  sendFeeEstimateReady = false;
  byId('amount-validation').hidden = true;
  byId('amount-validation').textContent = '';
  byId('send-amount').value = '';
  setStage('amount');
  renderAmountStep();
  void loadSendFeeEstimate(spend);
});
byId('retry-fee').addEventListener('click', () => {
  setSendStatus('');
  void loadSendFeeEstimate();
});
byId('edit-recipient').addEventListener('click', () => { setSendStatus(''); setStage('recipient'); });
document.querySelectorAll('[data-amount]').forEach((button) => button.addEventListener('click', () => {
  if (button.dataset.amount === 'max') {
    const available = Number(currentSpend?.lock?.balance?.confirmed || 0);
    const max = Math.max(0, available - sendFeeEstimateSats - 546);
    byId('send-amount').value = max ? String(max) : '';
  } else {
    byId('send-amount').value = button.dataset.amount;
  }
  byId('send-amount').dispatchEvent(new Event('input', { bubbles: true }));
}));
byId('send-amount').addEventListener('input', () => {
  const validation = byId('amount-validation');
  const raw = byId('send-amount').value.trim();
  if (!raw) {
    validation.textContent = '';
    validation.className = 'field-validation';
    validation.hidden = true;
    renderAmountStep();
    return;
  }
  const amount = parseSats(raw);
  renderAmountStep();
  const confirmed = Number(currentSpend?.lock?.balance?.confirmed || 0);
  const valid = amount !== null && currentSpend?.sourceCanCover && amount + sendFeeEstimateSats + 546 <= confirmed;
  validation.textContent = amount === null
    ? 'Enter a positive whole number of sats.'
    : valid ? '' : !currentSpend?.sourceCanCover
      ? 'No single funded vault can cover this amount. Sending from multiple vaults is not supported yet.'
      : 'Amount plus the estimated fee must leave enough for a fresh vault.';
  validation.className = `field-validation${valid ? '' : ' invalid'}`;
  validation.hidden = valid;
});
byId('amount-info').addEventListener('click', () => {
  const row = byId('amount-info').parentElement;
  const open = !row.classList.contains('is-open');
  row.classList.toggle('is-open', open);
  byId('amount-info').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (event) => {
  const row = byId('amount-info').parentElement;
  if (!row.contains(event.target)) {
    row.classList.remove('is-open');
    byId('amount-info').setAttribute('aria-expanded', 'false');
  }
});
byId('amount-info').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    byId('amount-info').parentElement.classList.remove('is-open');
    byId('amount-info').setAttribute('aria-expanded', 'false');
  }
});
byId('visibility-toggle').addEventListener('click', () => {
  balanceHidden = !balanceHidden;
  renderBalance();
  renderHistory();
});
byId('coin-unit').addEventListener('click', () => {
  balanceInSats = !balanceInSats;
  renderBalance();
});
byId('network').addEventListener('change', async () => {
  activeNetworkId = byId('network').value;
  setRefreshIndicator('idle');
  await chrome.storage.local.set({ [NETWORK_KEY]: activeNetworkId });
  await loadLocks();
  renderVaults();
  if (currentLocks.length) refreshBalances();
});
byId('send-open').addEventListener('click', () => openSend());
byId('receive-open').addEventListener('click', () => receive().catch((error) => showBalanceStatus(error.message || 'Could not open receive.')));
byId('empty-receive').addEventListener('click', () => receive().catch((error) => showBalanceStatus(error.message || 'Could not open receive.')));
const settingsDrawer = byId('settings-drawer');
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'pqsb:wallet-auto-locked') return;
  closeSettingsDrawer();
  showSecurity('unlock');
  byId('unlock-password').value = '';
  byId('unlock-error').textContent = 'Wallet locked after inactivity.';
  byId('unlock-error').hidden = false;
});
function closeSettingsDrawer() {
  if (settingsDrawer.contains(document.activeElement)) byId('settings-open').focus({ preventScroll: true });
  settingsDrawer.classList.remove('is-open');
  settingsDrawer.setAttribute('aria-hidden', 'true');
  settingsDrawer.inert = true;
}
byId('settings-open').addEventListener('click', () => { settingsDrawer.inert = false; settingsDrawer.setAttribute('aria-hidden', 'false'); requestAnimationFrame(() => settingsDrawer.classList.add('is-open')); });
byId('drawer-close').addEventListener('click', closeSettingsDrawer);
byId('settings-drawer-backdrop').addEventListener('click', closeSettingsDrawer);
byId('open-fullscreen').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') }));
byId('switch-side-panel').addEventListener('click', async () => {
  if (!chrome.sidePanel?.open) {
    showBalanceStatus('Side panel is unavailable in this version of Chrome.');
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.windowId) throw new Error('Could not find the active browser window.');
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (error) {
    console.error('Could not open the PQ Wallet side panel.', error);
    showBalanceStatus('Could not open the side panel. Try again from a regular browser tab.');
  }
});
byId('open-settings-page').addEventListener('click', () => showDrawerPage('settings'));
byId('open-addresses-page').addEventListener('click', () => {
  showDrawerPage('addresses');
  loadLocks().then(renderDrawerAddresses).catch((error) => {
    const list = byId('drawer-address-list');
    list.replaceChildren();
    const message = document.createElement('p');
    message.className = 'drawer-description drawer-status error';
    message.textContent = error instanceof Error ? error.message : 'Could not load addresses.';
    list.append(message);
  });
});
byId('open-backup-page').addEventListener('click', () => showDrawerPage('backup'));
byId('lock-wallet-menu').addEventListener('click', async () => { await sendMessage({ type: 'pqsb:lock-wallet' }); closeSettingsDrawer(); showSecurity('unlock'); });
byId('create-settings').addEventListener('click', () => {
  byId('create-dialog').close();
  settingsDrawer.inert = false;
  settingsDrawer.setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => {
    settingsDrawer.classList.add('is-open');
    showDrawerPage('settings');
  });
});
byId('create').addEventListener('click', () => createVault().catch(() => {}));
byId('copy-receive').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(byId('receive-address').dataset.address);
    byId('receive-status').textContent = '';
    renderReceiveCopyButton(true);
    clearTimeout(receiveCopyResetTimer);
    receiveCopyResetTimer = setTimeout(() => {
      if (!byId('receive-view').hidden) renderReceiveCopyButton();
    }, 1_800);
  } catch {
    byId('receive-status').textContent = 'Could not copy the address. Select and copy it manually.';
  }
});
document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => byId(button.dataset.close).close()));
document.querySelectorAll('dialog').forEach((element) => element.addEventListener('click', (event) => {
  if (event.target === element) element.close();
}));

byId('preview-spend').addEventListener('click', async () => {
  if (!currentSpend) return;
  const destination = byId('destination').value.trim();
  const recipientSats = parseSats(byId('send-amount').value);
  const lock = currentSpend.lock;
  const base = apiBases[lock.networkId];
  const button = byId('preview-spend');
  const originalButtonContent = button.innerHTML;
  const showLoading = (label) => {
    const spinner = document.createElement('span');
    spinner.className = 'button-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = label;
    button.replaceChildren(spinner, text);
    button.setAttribute('aria-busy', 'true');
  };
  button.disabled = true;
  showLoading('Checking funding and fees…');
  setSendStatus('');
  try {
    if (!destination) throw new Error('Enter the recipient Bitcoin address.');
    if (recipientSats === null) throw new Error('Enter a positive whole number of sats.');
    if (recipientSats > Number(lock.balance?.confirmed || 0)) throw new Error('Amount exceeds this vault’s confirmed balance.');
    const [utxos, fees] = await Promise.all([
      fetchJsonWithTimeout(`${base}/address/${encodeURIComponent(lock.address)}/utxo`, 30_000, 'confirmed vault funding'),
      fetchJsonWithTimeout(`${base}/v1/fees/recommended`, 30_000, 'the current fee estimate'),
    ]);
    const confirmed = Array.isArray(utxos) ? utxos.filter((utxo) => utxo.status?.confirmed && Number.isSafeInteger(utxo.value) && utxo.value > 0) : [];
    if (confirmed.length !== 1) throw new Error(confirmed.length ? 'This vault has multiple confirmed outputs. The signer handles one funding output at a time; it will not combine them.' : 'No confirmed funding output was found. Refresh after the deposit confirms.');
    const feeRate = Math.max(1, Number(fees.halfHourFee || fees.hourFee || 1));
    const feeSats = Math.max(1_000, Math.ceil(feeRate * 1_150));
    if (feeSats > 20_000) throw new Error(`Current estimated fee is ${sats(feeSats)}, above the 20,000 sat limit.`);
    const funding = confirmed[0];
    const changeSats = funding.value - recipientSats - feeSats;
    if (changeSats < 546) throw new Error('This amount leaves too little for a fresh PQSB change vault after the network fee. Lower the amount.');
    let changeLock = currentSpend.changeLock;
    if (changeLock) {
      const savedChangeLock = await sendMessage({ type: 'pqsb:get-lock-info', lockId: changeLock.id });
      if (!savedChangeLock?.ok || !savedChangeLock.found || savedChangeLock.address !== changeLock.address) changeLock = null;
    }
    if (!changeLock) {
      showLoading('Creating fresh change vault…');
      const created = await sendMessage({
        type: 'pqsb:create-lock', level: lock.level, networkId: lock.networkId,
        label: `Change vault · Level ${lock.level}`,
      });
      if (!created?.ok) throw new Error(created?.error || 'Could not create the fresh PQSB change vault.');
      changeLock = created;
      await loadLocks();
    }
    currentSpend.changeLock = changeLock;
    currentSpend.changeLockId = changeLock.id;
    currentSpend.changeDestination = changeLock.address;
    showLoading('Preparing transaction…');
    const built = await withTimeout(sendMessage({
      type: 'pqsb:build-spend',
      request: {
        fundingTxid: funding.txid, fundingVout: funding.vout, amountSats: funding.value,
        recipientSats, feeSats, destination, changeDestination: changeLock.address, networkId: lock.networkId,
      },
    }), 30_000, 'PQSB preview took too long. Close and reopen the send form, then try again.');
    if (!built?.ok) throw new Error(built?.error || 'Could not prepare the spend transaction.');
    currentSpend = { ...currentSpend, destination, recipientSats, funding, feeSats, changeSats: built.changeSats, txHex: built.txHex };
    const summary = byId('send-summary');
    summary.replaceChildren();
    const amountCard = document.createElement('div');
    amountCard.className = 'review-amount-card';
    const amountLabel = document.createElement('span');
    amountLabel.className = 'review-amount-label';
    amountLabel.textContent = 'YOU SEND';
    const amountValue = document.createElement('strong');
    amountValue.textContent = Number(built.sendSats).toLocaleString();
    const amountUnit = document.createElement('span');
    amountUnit.textContent = 'sats';
    const amountCoin = document.createElement('small');
    amountCoin.textContent = coinAmount(built.sendSats, lock.networkId);
    amountCard.append(amountLabel, amountValue, amountUnit, amountCoin);
    summary.append(amountCard);
    const recipient = document.createElement('div');
    recipient.className = 'review-recipient-card';
    const recipientLabel = document.createElement('span');
    recipientLabel.className = 'send-summary-label';
    recipientLabel.textContent = 'TO';
    const recipientAddress = document.createElement('span');
    recipientAddress.className = 'review-address';
    const chunks = destination.match(/.{1,4}/g) || [destination];
    chunks.forEach((chunk, index) => {
      const part = document.createElement('span');
      part.textContent = chunk;
      if (index < 2 || index >= chunks.length - 2) part.className = 'address-edge';
      recipientAddress.append(part);
    });
    recipient.append(recipientLabel, recipientAddress);
    summary.append(recipient);
    const feeRow = document.createElement('div');
    feeRow.className = 'review-fee-row';
    feeRow.innerHTML = `<span>Network fee</span><strong>${feeSats.toLocaleString()} sats</strong>`;
    summary.append(feeRow);
    const advanced = document.createElement('details');
    advanced.className = 'send-advanced';
    const advancedLabel = document.createElement('summary');
    advancedLabel.textContent = 'Advanced details';
    advanced.append(advancedLabel);
    const details = document.createElement('div');
    details.className = 'send-summary-details';
    for (const [label, value] of [
      ['Vault', `PQSB · Level ${lock.level}`],
      ['From vault', lock.address],
      ['Change to fresh vault', changeLock.address], ['Returned amount', coinAmount(built.changeSats, lock.networkId)],
      ...(lock.networkId === 'mainnet' ? [['Mainnet', 'This transaction moves real BTC.']] : []),
    ]) {
      const row = document.createElement('div');
      row.className = 'send-summary-row';
      const name = document.createElement('span');
      name.textContent = label;
      const content = document.createElement('span');
      content.textContent = value;
      row.append(name, content);
      details.append(row);
    }
    advanced.append(details);
    summary.append(advanced);
    setStage('review');
    setSendStatus('Check the start and end of the address. This can’t be undone.', false, true);
  } catch (error) {
    setSendStatus(error instanceof Error ? error.message : 'Could not review PQSB spend.');
  } finally {
    button.innerHTML = originalButtonContent;
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
});

byId('sign-spend').addEventListener('click', async () => {
  if (!currentSpend) return;
  const spend = currentSpend;
  const button = byId('sign-spend');
  button.disabled = true;
  byId('progress-send-amount').textContent = sats(spend.recipientSats);
  byId('progress-send-recipient').textContent = displayAddress(spend.destination || '');
  byId('progress-send-recipient').title = spend.destination || '';
  setStage('search');
  try {
    while (spend.tries < 100_000_000 && !spend.cancelled) {
      renderTryCounter(spend.tries);
      const result = await sendMessage({
        type: 'pqsb:sign-spend', lockId: spend.lock.id,
        fundingTxid: spend.funding.txid, fundingVout: spend.funding.vout,
        amountSats: spend.funding.value, recipientSats: spend.recipientSats,
        destination: spend.destination,
        changeLockId: spend.changeLockId,
        changeDestination: spend.changeDestination || spend.changeLock?.address,
        txHex: spend.txHex, startSequence: spend.cursor.sequence,
        startLocktime: spend.cursor.locktime, maxTries: 500_000, maxFeeSats: 20_000,
      });
      if (spend.cancelled || currentSpend !== spend) return;
      if (!result?.ok) throw new Error(result?.error || 'PQSB signer failed.');
      spend.tries += Number(result.tries || 0);
      if (result.complete) {
        spend.signedTx = result.signedTx;
        spend.txid = result.txid;
        byId('signed-send-amount').textContent = sats(spend.recipientSats);
        byId('signed-send-recipient').textContent = displayAddress(spend.destination);
        byId('signed-send-recipient').title = spend.destination;
        byId('signed-fee').textContent = sats(spend.feeSats);
        setStage('signed');
        byId('signed-txid').href = `${explorerTxBases[currentSpend.lock.networkId]}${result.txid}`;
        byId('signed-txid').textContent = result.txid;
        setSendStatus(`Signed locally after ${spend.tries.toLocaleString()} tries.`, true);
        return;
      }
      spend.cursor = { sequence: result.nextSequence, locktime: result.nextLocktime };
    }
    if (spend.cancelled || currentSpend !== spend) return;
    setStage('review');
    setSendStatus('Search paused after 100 million tries. Click Sign PQSB spend to continue.');
  } catch (error) {
    setStage('review');
    setSendStatus(error instanceof Error ? error.message : 'PQSB signing failed.');
  } finally {
    button.disabled = false;
  }
});

byId('broadcast-spend').addEventListener('click', async () => {
  if (!currentSpend?.signedTx) return;
  const button = byId('broadcast-spend');
  const originalContent = button.innerHTML;
  button.disabled = true;
  button.innerHTML = '<span class="button-spinner" aria-hidden="true"></span><span>Broadcasting</span>';
  byId('cancel-spend').hidden = true;
  setSendStatus('');
  try {
    const base = apiBases[currentSpend.lock.networkId];
    const response = await fetch(`${base}/tx`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: currentSpend.signedTx });
    const submittedTxid = (await response.text()).trim().toLowerCase();
    if (!response.ok) throw new Error(`Mempool.space returned HTTP ${response.status}: ${submittedTxid.slice(0, 180)}`);
    if (submittedTxid !== currentSpend.txid) throw new Error('Explorer returned a different transaction ID than the signed transaction.');
    const marked = await sendMessage({ type: 'pqsb:mark-broadcast', lockId: currentSpend.lock.id, txid: submittedTxid });
    if (!marked?.ok) throw new Error(marked?.error || 'Submitted, but the local vault status could not be updated.');
    const sentHistoryItem = {
      txid: submittedTxid,
      direction: 'sent',
      amountSats: currentSpend.recipientSats,
      netSats: -Number(currentSpend.funding.value || currentSpend.recipientSats),
      confirmed: false,
      blockTime: 0,
      firstSeen: Date.now(),
    };
    activity = [sentHistoryItem, ...activity.filter((tx) => tx.txid !== submittedTxid)].slice(0, 10);
    renderHistory();
    const historyStored = await chrome.storage.local.get(HISTORY_KEY);
    const savedHistory = historyStored[HISTORY_KEY] && typeof historyStored[HISTORY_KEY] === 'object' ? historyStored[HISTORY_KEY] : {};
    savedHistory[currentSpend.lock.networkId] = activity;
    await chrome.storage.local.set({ [HISTORY_KEY]: savedHistory });
    networkSnapshots[currentSpend.lock.networkId] = { ...networkSnapshots[currentSpend.lock.networkId], history: activity };
    storageWriteQueue = storageWriteQueue.catch(() => {}).then(() => chrome.storage.local.set({ [SNAPSHOT_KEY]: networkSnapshots }));
    await storageWriteQueue;
    byId('sent-txid').textContent = submittedTxid;
    byId('sent-explorer').href = `${explorerTxBases[currentSpend.lock.networkId]}${submittedTxid}`;
    byId('send-error-text').textContent = '';
    byId('send-error').className = 'flow-status';
    setStage('broadcast');
    setSendStatus('Submitted to Mempool.space. Submission is not confirmation.', true);
    await refreshBalances();
  } catch (error) {
    setSendStatus(error instanceof Error ? error.message : 'Could not broadcast the signed transaction.');
  } finally {
    button.innerHTML = originalContent;
    button.disabled = false;
    if (sendStage === 'signed') byId('cancel-spend').hidden = false;
  }
});

byId('copy-raw').addEventListener('click', async () => {
  if (!currentSpend?.signedTx) return;
  await navigator.clipboard.writeText(currentSpend.signedTx);
  setSendStatus('Signed transaction hex copied.', true);
});
byId('done-send').addEventListener('click', () => showView('home'));
byId('cancel-spend').addEventListener('click', () => {
  if (currentSpend) currentSpend.cancelled = true;
  currentSpend = null;
  showView('home');
});

function updatePasswordSetup() {
  const password = byId('setup-password').value;
  const confirmation = byId('confirm-password').value;
  const checks = [password.length >= 8, /[a-z]/.test(password) && /[A-Z]/.test(password), /[0-9]/.test(password) || /[^A-Za-z0-9]/.test(password)];
  const score = password ? (checks[0] ? 1 + Number(checks[1]) + Number(checks[2]) + Number(password.length >= 12) : 1) : 0;
  const colors = ['#23233a', '#fb7185', '#f5b83d', '#7cc4ff', '#52d6a0'];
  const labels = ['', 'Weak', 'Fair', 'Good', 'Strong'];
  document.querySelectorAll('.password-strength i').forEach((bar, index) => {
    bar.style.background = index < score ? colors[score] : '#23233a';
  });
  byId('password-strength-label').textContent = password ? labels[score] : '';
  const guidance = !password ? 'Use 8+ characters with upper and lower case letters and a number or symbol. 12+ characters is stronger.'
    : !checks[0] ? 'Use at least 8 characters.'
      : !checks[1] ? 'Mix upper and lower case letters.'
        : !checks[2] ? 'Add a number or symbol.'
          : password.length < 12 ? 'Good. Use 12+ characters for a stronger password.' : 'Strong password.';
  byId('password-guidance').textContent = guidance;
  byId('password-guidance').className = `security-hint${checks.every(Boolean) ? ' success' : ''}`;
  const matches = confirmation.length > 0 && confirmation === password;
  byId('password-match').textContent = !confirmation ? '' : matches ? 'Passwords match.' : 'Passwords don’t match.';
  byId('password-match').className = `security-hint${confirmation ? matches ? ' success' : ' error' : ''}`;
  byId('create-wallet-password').disabled = !checks.every(Boolean) || !matches || !byId('password-ack').checked;
}

function beginSeedSetup() {
  onboardingMnemonic = generateMnemonic(wordlist, 256);
  attachingRecoveryPhrase = false;
  byId('seed-setup-title').textContent = 'Back up your wallet';
  byId('seed-setup-description').textContent = 'These 24 words derive your PQSB vault keys. Write them down in order and store them offline.';
  byId('seed-continue').querySelector('span').textContent = 'Continue';
  byId('seed-words').replaceChildren(...onboardingMnemonic.split(' ').map((word, index) => {
    const item = document.createElement('li');
    item.innerHTML = `<span>${index + 1}</span><strong></strong>`;
    item.querySelector('strong').textContent = word;
    return item;
  }));
  byId('seed-saved').checked = false;
  byId('seed-continue').disabled = true;
  showSecurity('seed');
}
function beginSeedAttachment() {
  onboardingMnemonic = generateMnemonic(wordlist, 256);
  attachingRecoveryPhrase = true;
  byId('seed-setup-title').textContent = 'Add a recovery key';
  byId('seed-setup-description').textContent = 'This phrase derives new PQSB vault keys. Keep an encrypted backup of your existing vault records too.';
  byId('seed-continue').querySelector('span').textContent = 'Save recovery key';
  byId('seed-words').replaceChildren(...onboardingMnemonic.split(' ').map((word, index) => {
    const item = document.createElement('li');
    item.innerHTML = `<span>${index + 1}</span><strong></strong>`;
    item.querySelector('strong').textContent = word;
    return item;
  }));
  byId('seed-saved').checked = false;
  byId('seed-continue').disabled = true;
  showSecurity('seed');
}
byId('seed-saved').addEventListener('change', () => { byId('seed-continue').disabled = !byId('seed-saved').checked; });
byId('seed-continue').addEventListener('click', async () => {
  if (!byId('seed-saved').checked) return;
  if (!attachingRecoveryPhrase) { showSecurity('setup'); byId('setup-password').focus(); return; }
  const button = byId('seed-continue');
  button.disabled = true;
  button.querySelector('span').textContent = 'Saving recovery key…';
  byId('seed-error').hidden = true;
  try {
    const result = await sendMessage({ type: 'pqsb:attach-recovery-phrase', mnemonic: onboardingMnemonic });
    if (!result?.ok) throw new Error(result?.error || 'Could not save this recovery key.');
    onboardingMnemonic = '';
    byId('seed-words').replaceChildren();
    await initializeWalletContent();
  } catch (error) {
    byId('seed-error').textContent = error instanceof Error ? error.message : 'Could not save this recovery key.';
    byId('seed-error').hidden = false;
    button.querySelector('span').textContent = 'Save recovery key';
    button.disabled = !byId('seed-saved').checked;
  }
});
byId('copy-seed').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(onboardingMnemonic); byId('copy-seed').textContent = 'Copied'; }
  catch { byId('seed-error').textContent = 'Clipboard unavailable. Write down the words in order.'; byId('seed-error').hidden = false; }
});

for (const id of ['setup-password', 'confirm-password']) byId(id).addEventListener('input', updatePasswordSetup);
byId('password-ack').addEventListener('change', updatePasswordSetup);
document.querySelectorAll('.password-visibility').forEach((button) => button.addEventListener('click', () => {
  const input = byId(button.dataset.passwordTarget);
  const visible = input.type === 'password';
  input.type = visible ? 'text' : 'password';
  button.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
  button.innerHTML = visible
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7c1.6 0 3-.4 4.3-1M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
}));
byId('create-wallet-password').addEventListener('click', async () => {
  const button = byId('create-wallet-password');
  const passphrase = byId('setup-password').value;
  let walletCreated = false;
  button.disabled = true;
  button.querySelector('span').textContent = 'Creating password…';
  byId('setup-error').hidden = true;
  try {
    const result = await sendMessage({ type: 'pqsb:create-wallet-password', passphrase, mnemonic: onboardingMnemonic });
    if (!result?.ok) throw new Error(result?.error || 'Could not encrypt this wallet.');
    walletCreated = true;
    onboardingMnemonic = '';
    byId('seed-words').replaceChildren();
    byId('copy-seed').textContent = 'Copy phrase';
    byId('setup-password').value = '';
    byId('confirm-password').value = '';
    byId('password-ack').checked = false;
    showSecurity('success');
  } catch (error) {
    if (walletCreated) {
      showSecurity('unlock');
      byId('unlock-error').textContent = `Wallet encrypted. Reopen PQ Wallet to continue. ${error instanceof Error ? error.message : ''}`.trim();
      byId('unlock-error').hidden = false;
      return;
    }
    byId('setup-error').textContent = error instanceof Error ? error.message : 'Could not encrypt this wallet.';
    byId('setup-error').hidden = false;
    button.querySelector('span').textContent = 'Create password';
    updatePasswordSetup();
  }
});
byId('unlock-password').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') byId('unlock-wallet').click();
});
byId('unlock-password').addEventListener('input', () => {
  byId('unlock-error').hidden = true;
  byId('unlock-password-field').querySelector('.security-input').classList.remove('has-error');
});
byId('unlock-wallet').addEventListener('click', async () => {
  const button = byId('unlock-wallet');
  const passphrase = byId('unlock-password').value;
  if (!passphrase) {
    byId('unlock-error').querySelector('span').textContent = 'Enter your password.';
    byId('unlock-error').hidden = false;
    byId('unlock-password-field').querySelector('.security-input').classList.add('has-error');
    return;
  }
  button.disabled = true;
  button.classList.add('is-loading');
  button.querySelector('span').textContent = 'Unlocking…';
  byId('unlock-error').hidden = true;
  try {
    const result = await sendMessage({ type: 'pqsb:unlock-wallet', passphrase });
    if (!result?.ok) throw new Error(result?.error || 'Could not unlock this wallet.');
    byId('unlock-password').value = '';
    const state = await sendMessage({ type: 'pqsb:wallet-state' });
    if (!state?.ok) throw new Error(state?.error || 'Could not check the wallet profile.');
    if (state.onboardingComplete === false) {
      await chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html?resume=1') });
      return;
    }
    await initializeWalletContent();
  } catch (error) {
    byId('unlock-error').querySelector('span').textContent = error instanceof Error ? error.message : 'Could not unlock this wallet.';
    byId('unlock-error').hidden = false;
    byId('unlock-password-field').querySelector('.security-input').classList.add('has-error');
    button.querySelector('span').textContent = 'Unlock wallet';
  } finally {
    button.classList.remove('is-loading');
    button.disabled = false;
  }
});
byId('forgot-password').addEventListener('click', () => byId('forgot-password-dialog').showModal());
byId('forgot-password-close').addEventListener('click', () => byId('forgot-password-dialog').close());
byId('forgot-password-erase').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const copy = byId('forgot-password-copy');
  const originalCopy = copy.textContent;
  button.disabled = true;
  button.textContent = 'Erasing wallet…';
  try {
    const response = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'pqsb:erase-wallet' }, (result) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
    });
    if (!response?.ok || response.erased !== true) throw new Error(response?.error || 'Could not erase this wallet.');
    byId('forgot-password-dialog').close();
    await chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html?restore=1') });
  } catch (error) {
    copy.textContent = error instanceof Error ? error.message : 'Could not erase this wallet. Try again.';
    button.textContent = 'Try again';
    button.disabled = false;
  }
  if (!button.disabled) setTimeout(() => {
    copy.textContent = originalCopy;
    button.textContent = 'Erase wallet and restore';
  }, 4000);
});
byId('forgot-password-dialog').addEventListener('click', (event) => {
  if (event.target === byId('forgot-password-dialog')) byId('forgot-password-dialog').close();
});

const BACKUP_FORMAT = 'pq-wallet-encrypted-backup';
const BACKUP_PAYLOAD_FORMAT = 'pq-wallet-backup-payload';
const BACKUP_VERSION = 1;
const BACKUP_ITERATIONS = 600_000;
let drawerAddressFilter = 'all';
let drawerBackupBlob = null;

function showDrawerPage(page) {
  const views = { home: 'settings-menu-home', addresses: 'drawer-addresses', backup: 'drawer-backup', settings: 'drawer-settings' };
  for (const [name, id] of Object.entries(views)) byId(id).hidden = name !== page;
  byId('drawer-close').hidden = page !== 'home';
  if (page === 'settings') { loadDrawerLevel(); loadDrawerAutoLock(); }
}

function showDrawerStatus(id, message) {
  const target = byId(id);
  target.textContent = message;
  target.className = 'drawer-status error';
}

function drawerAddressState(lock) {
  if (lock.spentBy || lock.lock?.spent_by) return 'spent';
  return Number(lock.balance?.confirmed || 0) + Number(lock.balance?.unconfirmed || 0) > 0 ? 'funded' : 'fresh';
}

function renderDrawerAddresses() {
  const list = byId('drawer-address-list');
  const rows = allLocks.filter((lock) => drawerAddressFilter === 'all' || drawerAddressState(lock) === drawerAddressFilter);
  list.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'drawer-description';
    empty.textContent = drawerAddressFilter === 'all' ? 'No vault addresses yet.' : `No ${drawerAddressFilter} addresses.`;
    list.append(empty);
    return;
  }
  for (const lock of rows) {
    const state = drawerAddressState(lock);
    const card = document.createElement('article');
    card.className = `drawer-address-card ${state}`;
    const top = document.createElement('div');
    top.className = 'drawer-address-top';
    const badge = document.createElement('span');
    badge.className = 'drawer-address-state';
    badge.textContent = state.toUpperCase();
    top.append(badge);
    if (state !== 'spent') {
      const copy = document.createElement('button');
      copy.className = 'drawer-address-copy';
      copy.type = 'button';
      copy.setAttribute('aria-label', 'Copy address');
      copy.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(lock.address); copy.setAttribute('aria-label', 'Address copied'); }
        catch { showBalanceStatus('Could not copy the address.'); }
      });
      top.append(copy);
    } else {
      const warning = document.createElement('span');
      warning.className = 'drawer-address-balance';
      warning.textContent = 'Do not reuse';
      top.append(warning);
    }
    const address = document.createElement('div');
    address.className = 'drawer-address-value';
    address.textContent = lock.address || '';
    const balance = document.createElement('div');
    balance.className = 'drawer-address-balance';
    balance.textContent = state === 'spent'
      ? 'Spent · never receive here again'
      : `${Number(lock.balance?.confirmed || 0).toLocaleString()} sats confirmed${Number(lock.balance?.unconfirmed || 0) ? ` · ${Number(lock.balance.unconfirmed).toLocaleString()} sats unconfirmed` : ''}`;
    card.append(top, address, balance);
    list.append(card);
  }
}

function encodeBackupBytes(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

async function deriveBackupKey(passphrase, salt, usages, iterations = BACKUP_ITERATIONS) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, usages);
}

async function createDrawerBackup() {
  const passphrase = byId('drawer-backup-passphrase').value;
  const confirmation = byId('drawer-backup-confirm').value;
  const status = byId('drawer-backup-create-status');
  if (passphrase.length < 12) return showDrawerStatus(status.id, 'Use a passphrase with at least 12 characters.');
  if (passphrase !== confirmation) return showDrawerStatus(status.id, 'Passphrases don’t match.');
  const [vaultResult, stored] = await Promise.all([
    sendMessage({ type: 'pqsb:get-locks' }),
    chrome.storage.local.get([LEVEL_KEY, NETWORK_KEY, HISTORY_KEY, SNAPSHOT_KEY]),
  ]);
  if (!vaultResult?.ok) throw new Error(vaultResult?.error || 'Unlock the wallet before creating a backup.');
  const payload = {
    format: BACKUP_PAYLOAD_FORMAT, version: BACKUP_VERSION, createdAt: new Date().toISOString(),
    locks: vaultResult.locks && typeof vaultResult.locks === 'object' ? vaultResult.locks : {},
    settings: { defaultLevel: SUPPORTED_LEVELS.includes(Number(stored[LEVEL_KEY])) ? Number(stored[LEVEL_KEY]) : 72, networkId: networkNames[stored[NETWORK_KEY]] ? stored[NETWORK_KEY] : 'testnet4' },
    history: stored[HISTORY_KEY] && typeof stored[HISTORY_KEY] === 'object' ? stored[HISTORY_KEY] : {},
    snapshots: stored[SNAPSHOT_KEY] && typeof stored[SNAPSHOT_KEY] === 'object' ? stored[SNAPSHOT_KEY] : {},
  };
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBackupKey(passphrase, salt, ['encrypt']);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  const backup = {
    format: BACKUP_FORMAT, version: BACKUP_VERSION,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: BACKUP_ITERATIONS, salt: encodeBackupBytes(salt) },
    cipher: { name: 'AES-GCM', iv: encodeBackupBytes(iv) }, ciphertext: encodeBackupBytes(new Uint8Array(ciphertext)),
  };
  drawerBackupBlob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  byId('drawer-backup-passphrase').value = '';
  byId('drawer-backup-confirm').value = '';
  status.textContent = '';
  status.className = 'drawer-status';
  byId('drawer-backup-form').hidden = true;
  byId('drawer-backup-done').hidden = false;
}

function saveDrawerBackup() {
  if (!drawerBackupBlob) return;
  const url = URL.createObjectURL(drawerBackupBlob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `pq-wallet-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function loadDrawerLevel() {
  const stored = await chrome.storage.local.get(LEVEL_KEY);
  const selected = Number(stored[LEVEL_KEY]);
  const level = SUPPORTED_LEVELS.includes(selected) ? selected : 72;
  document.querySelectorAll('.drawer-level').forEach((button) => {
    button.classList.toggle('active', Number(button.dataset.level) === level);
    button.dataset.saved = String(level);
  });
  byId('drawer-save-level').hidden = true;
  byId('drawer-level-status').textContent = '';
}

async function loadDrawerAutoLock() {
  const result = await sendMessage({ type: 'pqsb:get-auto-lock-settings' });
  if (!result?.ok) return;
  const enabled = result.enabled !== false;
  const minutes = [1, 5, 15, 30].includes(Number(result.minutes)) ? Number(result.minutes) : 5;
  const toggle = byId('drawer-auto-lock-toggle');
  toggle.setAttribute('aria-checked', String(enabled));
  toggle.classList.toggle('enabled', enabled);
  byId('drawer-auto-lock-options').classList.toggle('disabled', !enabled);
  document.querySelectorAll('[data-auto-lock-min]').forEach((button) => button.classList.toggle('active', Number(button.dataset.autoLockMin) === minutes));
}

async function saveDrawerAutoLock(enabled, minutes) {
  const result = await sendMessage({ type: 'pqsb:set-auto-lock-settings', enabled, minutes });
  if (!result?.ok) throw new Error(result?.error || 'Could not save auto-lock settings.');
  await loadDrawerAutoLock();
}

document.querySelectorAll('.drawer-back').forEach((button) => button.addEventListener('click', () => showDrawerPage('home')));
document.querySelectorAll('[data-address-filter]').forEach((button) => button.addEventListener('click', () => {
  drawerAddressFilter = button.dataset.addressFilter;
  document.querySelectorAll('[data-address-filter]').forEach((item) => item.classList.toggle('active', item === button));
  renderDrawerAddresses();
}));
byId('drawer-new-address').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await createVault({ reveal: false }); await loadLocks(); renderDrawerAddresses(); }
  catch (error) { showBalanceStatus(error instanceof Error ? error.message : 'Could not create an address.'); }
  finally { button.disabled = false; }
});
byId('drawer-create-backup').addEventListener('click', async (event) => {
  event.currentTarget.disabled = true;
  const status = byId('drawer-backup-create-status');
  status.textContent = 'Encrypting vault keys…';
  try { await createDrawerBackup(); }
  catch (error) { showDrawerStatus(status.id, error instanceof Error ? error.message : 'Could not create backup.'); }
  finally { event.currentTarget.disabled = false; }
});
byId('drawer-save-backup').addEventListener('click', saveDrawerBackup);
byId('drawer-backup-again').addEventListener('click', () => { drawerBackupBlob = null; byId('drawer-backup-done').hidden = true; byId('drawer-backup-form').hidden = false; });
byId('drawer-open-restore').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html?restore=1') }));
byId('drawer-change-password').addEventListener('click', () => {
  byId('drawer-password-sheet').hidden = false;
  byId('drawer-current-password').focus();
});
byId('drawer-auto-lock-toggle').addEventListener('click', async () => {
  const enabled = byId('drawer-auto-lock-toggle').getAttribute('aria-checked') !== 'true';
  try { await saveDrawerAutoLock(enabled, Number(document.querySelector('[data-auto-lock-min].active')?.dataset.autoLockMin) || 5); }
  catch (error) { byId('drawer-level-status').textContent = error instanceof Error ? error.message : 'Could not save auto-lock settings.'; byId('drawer-level-status').className = 'drawer-status error'; }
});
document.querySelectorAll('[data-auto-lock-min]').forEach((button) => button.addEventListener('click', async () => {
  if (byId('drawer-auto-lock-toggle').getAttribute('aria-checked') !== 'true') return;
  try { await saveDrawerAutoLock(true, Number(button.dataset.autoLockMin)); }
  catch (error) { byId('drawer-level-status').textContent = error instanceof Error ? error.message : 'Could not save auto-lock settings.'; byId('drawer-level-status').className = 'drawer-status error'; }
}));
function closeDrawerPasswordSheet() {
  byId('drawer-password-sheet').hidden = true;
  for (const id of ['drawer-current-password','drawer-new-password','drawer-confirm-password']) byId(id).value = '';
  byId('drawer-password-status').textContent = '';
}
byId('drawer-password-backdrop').addEventListener('click', closeDrawerPasswordSheet);
byId('drawer-save-password').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const status = byId('drawer-password-status');
  const currentPassphrase = byId('drawer-current-password').value;
  const newPassphrase = byId('drawer-new-password').value;
  if (!currentPassphrase) return showDrawerStatus(status.id, 'Enter your current password.');
  if (newPassphrase !== byId('drawer-confirm-password').value) return showDrawerStatus(status.id, 'New passwords don’t match.');
  button.disabled = true;
  status.textContent = 'Updating password…';
  status.className = 'drawer-status';
  try {
    const result = await sendMessage({ type: 'pqsb:change-wallet-password', currentPassphrase, newPassphrase });
    if (!result?.ok || !result.changed) throw new Error(result?.error || 'Could not change password.');
    status.textContent = 'Password updated.';
    status.className = 'drawer-status success';
    setTimeout(closeDrawerPasswordSheet, 900);
  } catch (error) { showDrawerStatus(status.id, error instanceof Error ? error.message : 'Could not change password.'); }
  finally { button.disabled = false; }
});
document.querySelectorAll('.drawer-level').forEach((button) => button.addEventListener('click', () => {
  document.querySelectorAll('.drawer-level').forEach((item) => item.classList.toggle('active', item === button));
  byId('drawer-save-level').hidden = Number(button.dataset.level) === Number(button.dataset.saved);
}));
byId('drawer-save-level').addEventListener('click', async () => {
  const selected = document.querySelector('.drawer-level.active');
  const level = Number(selected?.dataset.level);
  if (!SUPPORTED_LEVELS.includes(level)) return;
  await chrome.storage.local.set({ [LEVEL_KEY]: level });
  document.querySelectorAll('.drawer-level').forEach((button) => { button.dataset.saved = String(level); });
  byId('drawer-save-level').hidden = true;
  byId('drawer-level-status').textContent = `Default saved: level ${level}`;
  byId('drawer-level-status').className = 'drawer-status success';
  defaultLevel = level;
});
document.querySelectorAll('.drawer-backup-form input').forEach((input) => input.addEventListener('input', () => {
  byId('drawer-create-backup').disabled = byId('drawer-backup-passphrase').value.length < 12 || byId('drawer-backup-passphrase').value !== byId('drawer-backup-confirm').value;
}));

let lastSessionTouch = 0;
for (const eventName of ['pointerdown', 'keydown', 'touchstart']) document.addEventListener(eventName, () => {
  const now = Date.now();
  if (now - lastSessionTouch < 10_000) return;
  lastSessionTouch = now;
  sendMessage({ type: 'pqsb:touch-wallet-session' }).catch(() => {});
}, { passive: true });
byId('open-wallet-after-setup').addEventListener('click', () => initializeWalletContent().catch((error) => {
  showSecurity('success');
  byId('success-error').textContent = error instanceof Error ? error.message : 'Wallet is protected, but could not be opened.';
  byId('success-error').hidden = false;
}));

async function initializeWalletContent() {
  const stored = await chrome.storage.local.get([NETWORK_KEY, LEVEL_KEY]);
  const savedNetwork = stored[NETWORK_KEY];
  if (networkNames[savedNetwork]) activeNetworkId = savedNetwork;
  const savedLevel = Number(stored[LEVEL_KEY]);
  if (SUPPORTED_LEVELS.includes(savedLevel)) defaultLevel = savedLevel;
  byId('network').value = activeNetworkId;
  const locks = await loadLocks();
  showView('home');
  if (locks.length) await refreshBalances();
  else renderHistory();
}

async function initialize() {
  byId('security-loading').hidden = false;
  const state = await sendMessage({ type: 'pqsb:wallet-state' });
  if (!state?.ok) throw new Error(state?.error || 'Could not check wallet security.');
  if (!state.initialized) {
    if (!state.hasLegacyVaults) {
      await chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') });
      return;
    }
    beginSeedSetup();
    return;
  }
  if (!state.unlocked) {
    showSecurity('unlock');
    byId('unlock-password').focus();
    return;
  }
  if (!state.hasKeyring) {
    beginSeedAttachment();
    return;
  }
  if (state.onboardingComplete === false) {
    await chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html?resume=1') });
    return;
  }
  await initializeWalletContent();
}

initialize().catch((error) => {
  byId('security-loading').textContent = error instanceof Error ? error.message : 'Could not load wallet.';
  byId('security-loading').hidden = false;
});
import { generateMnemonic, wordlist } from './src/bip39.js';
