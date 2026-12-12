import { loadPqsbWasm } from './pqsb-wasm.js';
import { isValidSegwitAddress } from './bitcoin-address.js';
import { canonicalDappPaymentAddress, dappPaymentResultKey, dappPaymentResultMatches, recoverDappPaymentCommitment, reusableDappPaymentCommitment } from './dapp-payment-id.js';
import { DERIVATION_VERSION, deriveVaultEntropy, keyringFormat, normalizeRecoveryPhrase, seedFromRecoveryPhrase, signIdentityMessage } from './keyring.js';

let corePromise;
let lockWriteQueue = Promise.resolve();
let nextRecoveryRequestAt = 0;
const recoveryProviderCooldownUntil = new Map();
const recoveryProviderBackoffMs = new Map();
const LOCKS_KEY = 'pq-wallet-pqsb-locks-v1';
const WALLET_KEY = 'pq-wallet-encrypted-wallet-v1';
const SESSION_KEY = 'pq-wallet-unlock-session-v1';
const DAPP_CONNECTIONS_KEY = 'pq-wallet-active-dapp-connections-v1';
const DAPP_PENDING_KEY = 'pq-wallet-pending-dapp-requests-v1';
const DAPP_PAYMENT_RESULTS_KEY = 'pq-wallet-dapp-payment-results-v1';
const SIGNED_DAPP_REQUESTS_KEY = 'pq-wallet-signed-dapp-requests-v1';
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
const pendingDappConnections = new Map();
const pendingDappMessages = new Map();
const pendingDappPayments = new Map();
const pendingDappSettlements = new Map();
const pendingDappPaymentAdmissions = new Map();
const invalidatedDappRequestIds = new Set();
const dappDocumentGenerations = new Map();
const dappWorkerEpoch = crypto.randomUUID();
let dappConnectionWriteQueue = Promise.resolve();
let pendingDappWriteQueue = Promise.resolve();
let pendingDappRestorePromise = null;
let walletErasing = false;
let walletEraseGeneration = 0;

const pendingDappMaps = {
  connect: pendingDappConnections,
  message: pendingDappMessages,
  payment: pendingDappPayments,
};

function waitForPendingDappRequest(pending) {
  if (pending.response) return pending.response;
  pending.response = new Promise((resolve) => { pending.resolve = resolve; });
  return pending.response;
}

function updatePendingDappStorage(update) {
  const task = pendingDappWriteQueue.catch(() => {}).then(async () => {
    const stored = await chrome.storage.session.get(DAPP_PENDING_KEY);
    const requests = stored[DAPP_PENDING_KEY] && typeof stored[DAPP_PENDING_KEY] === 'object' ? stored[DAPP_PENDING_KEY] : {};
    const next = update({ ...requests });
    await chrome.storage.session.set({ [DAPP_PENDING_KEY]: next });
    await updatePendingDappBadge(Object.keys(next).length);
    return next;
  });
  pendingDappWriteQueue = task;
  return task;
}

async function updatePendingDappBadge(count) {
  const action = chrome.action || chrome.browserAction;
  if (!action?.setBadgeText) return;
  const text = count > 0 ? (count > 9 ? '9+' : String(count)) : '';
  try {
    await action.setBadgeBackgroundColor?.({ color: '#e5484d' });
    await action.setBadgeText({ text });
    await action.setTitle?.({ title: count > 0 ? `Poqum Wallet · ${count} approval${count === 1 ? '' : 's'} waiting` : 'Poqum Wallet' });
  } catch {
    // The toolbar badge is a convenience; the pending approvals remain available in the wallet.
  }
}

async function refreshPendingDappBadge() {
  const stored = await chrome.storage.session.get(DAPP_PENDING_KEY);
  const requests = stored[DAPP_PENDING_KEY] && typeof stored[DAPP_PENDING_KEY] === 'object' ? stored[DAPP_PENDING_KEY] : {};
  await updatePendingDappBadge(Object.keys(requests).length);
}

async function persistPendingDappRequest(kind, requestId, pending) {
  const saved = {
    id: requestId,
    kind,
    origin: pending.origin,
    tabId: pending.tabId,
    clientRequestId: pending.clientRequestId,
    createdAt: pending.createdAt || Date.now(),
    windowId: pending.windowId ?? null,
    documentGeneration: Number(pending.documentGeneration || 0),
    workerEpoch: pending.workerEpoch || dappWorkerEpoch,
    documentId: typeof pending.documentId === 'string' ? pending.documentId : null,
    connectionId: typeof pending.connectionId === 'string' ? pending.connectionId : null,
    ...(kind === 'message' ? { networkId: pending.networkId, message: pending.message } : {}),
    ...(kind === 'payment' ? { networkId: pending.networkId, address: pending.address, amountSats: pending.amountSats } : {}),
  };
  pending.createdAt = saved.createdAt;
  await updatePendingDappStorage((requests) => ({ ...requests, [requestId]: saved }));
}

async function persistNewPendingDappRequest(requestMap, kind, requestId, pending) {
  try {
    if (walletErasing) throw new Error('The wallet is being erased. Try again after setup is complete.');
    await persistPendingDappRequest(kind, requestId, pending);
    if (walletErasing) {
      await clearPendingDappRequest(requestId);
      throw new Error('The wallet is being erased. Try again after setup is complete.');
    }
  } catch (error) {
    if (requestMap.get(requestId) === pending) requestMap.delete(requestId);
    throw error;
  }
}

async function setPendingDappWindow(requestId, windowId) {
  if (walletErasing) return;
  await updatePendingDappStorage((requests) => requests[requestId]
    ? { ...requests, [requestId]: { ...requests[requestId], windowId } }
    : requests);
}

function clearPendingDappRequest(requestId) {
  return updatePendingDappStorage((requests) => {
    const next = { ...requests };
    delete next[requestId];
    return next;
  });
}

function persistDappPaymentResultAndClear(requestId, pending, result, eraseGeneration) {
  if (!pending || !result?.ok) return Promise.resolve(false);
  const task = pendingDappWriteQueue.catch(() => {}).then(async () => {
    if (eraseGeneration !== walletEraseGeneration || walletErasing) throw new Error('The wallet was erased before this payment result could be saved.');
    const stored = await chrome.storage.session.get(DAPP_PENDING_KEY);
    const requests = stored[DAPP_PENDING_KEY] && typeof stored[DAPP_PENDING_KEY] === 'object'
      ? { ...stored[DAPP_PENDING_KEY] } : {};
    const localStored = await chrome.storage.local.get(DAPP_PAYMENT_RESULTS_KEY);
    if (eraseGeneration !== walletEraseGeneration || walletErasing) throw new Error('The wallet was erased before this payment result could be saved.');
    const previous = localStored[DAPP_PAYMENT_RESULTS_KEY] && typeof localStored[DAPP_PAYMENT_RESULTS_KEY] === 'object'
      ? localStored[DAPP_PAYMENT_RESULTS_KEY]
      : {};
    const results = { ...previous };
    if (typeof pending.clientRequestId === 'string') {
      results[dappPaymentResultKey(pending.origin, pending.clientRequestId)] = {
        tabId: pending.tabId,
        origin: pending.origin,
        clientRequestId: pending.clientRequestId,
        address: pending.address,
        amountSats: pending.amountSats,
        networkId: pending.networkId,
        requestId,
        txid: result.txid,
        createdAt: Date.now(),
      };
    }
    delete requests[requestId];
    await chrome.storage.local.set({ [DAPP_PAYMENT_RESULTS_KEY]: results });
    if (eraseGeneration !== walletEraseGeneration || walletErasing) throw new Error('The wallet was erased before this payment result could be saved.');
    await chrome.storage.session.set({ [DAPP_PENDING_KEY]: requests });
    await updatePendingDappBadge(Object.keys(requests).length);
    return true;
  });
  pendingDappWriteQueue = task;
  return task;
}

async function findDappPaymentResult(sender, clientRequestId, payment) {
  if (typeof clientRequestId !== 'string') return null;
  const origin = new URL(sender.url).origin;
  const stored = await chrome.storage.local.get(DAPP_PAYMENT_RESULTS_KEY);
  const results = stored[DAPP_PAYMENT_RESULTS_KEY] && typeof stored[DAPP_PAYMENT_RESULTS_KEY] === 'object'
    ? stored[DAPP_PAYMENT_RESULTS_KEY]
    : {};
  const key = dappPaymentResultKey(origin, clientRequestId);
  let item = results[key];
  if (!item || item.origin !== origin) {
    const signedIndexStored = await chrome.storage.local.get(SIGNED_DAPP_REQUESTS_KEY);
    const signedIndex = signedIndexStored[SIGNED_DAPP_REQUESTS_KEY]
      && typeof signedIndexStored[SIGNED_DAPP_REQUESTS_KEY] === 'object'
      ? signedIndexStored[SIGNED_DAPP_REQUESTS_KEY]
      : {};
    const indexedCommitment = Object.values(signedIndex).find((commitment) => commitment?.origin === origin
      && commitment.clientRequestId === clientRequestId);
    if (indexedCommitment && !(await walletState()).unlocked) {
      throw new Error('Unlock Poqum, then retry this payment key to recover its saved signed transaction.');
    }
    // The signed commitment is written atomically with the encrypted wallet.
    // Recover it if the worker stopped after signing but before saving the
    // idempotency result pointer.
    if (!(await walletState()).unlocked) return null;
    const locks = await getLocks();
    const recovered = recoverDappPaymentCommitment(Object.entries(locks), { origin, clientRequestId, payment });
    if (!recovered) {
      if (indexedCommitment) {
        throw new Error('Poqum has a signing record for this payment key but cannot recover its transaction. Do not retry with a new key; contact Poqum support.');
      }
      return null;
    }
    item = { ...recovered, createdAt: Date.now() };
    const nextResults = { ...results, [key]: item };
    await chrome.storage.local.set({ [DAPP_PAYMENT_RESULTS_KEY]: nextResults });
  }
  if (!dappPaymentResultMatches(item, payment)) {
    throw new Error('This idempotencyKey was already used for a different payment. Choose a new key.');
  }
  if (!(await walletState()).unlocked) throw new Error('Unlock Poqum, then retry this payment key to recover its saved signed transaction.');
  const locks = await getLocks();
  const signedCommitment = Object.values(locks).find((lock) => lock.spendCommitment?.requestId === item.requestId
    && lock.spendCommitment.txid === item.txid && lock.spendCommitment.signedTransactionHex);
  if (!signedCommitment) throw new Error('Poqum cannot find the saved signed transaction for this payment key. Keep the payment request key and contact Poqum support.');
  return { ok: true, txid: item.txid, signedTransactionHex: signedCommitment.spendCommitment.signedTransactionHex, delivered: true };
}

function runPendingDappAction(kind, requestId, action) {
  const key = `${kind}:${requestId}`;
  const previous = pendingDappSettlements.get(key) || Promise.resolve();
  const task = previous.catch(() => {}).then(action);
  pendingDappSettlements.set(key, task);
  return task.finally(() => {
    if (pendingDappSettlements.get(key) === task) pendingDappSettlements.delete(key);
  });
}

async function settlePendingDappRequestNow(requestMap, kind, requestId, result) {
  const pending = requestMap.get(requestId);
  if (!pending) return false;
  if (result?.ok && kind !== 'payment' && typeof pending.resolve !== 'function') {
    throw new Error('The dApp is not ready to receive this signature. Return to the original dApp tab and retry.');
  }
  // Keep the live request and resolver until persistent cleanup succeeds.
  await clearPendingDappRequest(requestId);
  if (requestMap.get(requestId) !== pending) return false;
  requestMap.delete(requestId);
  pending.resolve?.(result);
  return true;
}

function settlePendingDappRequest(requestMap, kind, requestId, result) {
  return runPendingDappAction(kind, requestId, () => settlePendingDappRequestNow(requestMap, kind, requestId, result));
}

async function restorePendingDappRequests() {
  if (!pendingDappRestorePromise) {
    pendingDappRestorePromise = chrome.storage.session.get(DAPP_PENDING_KEY).then((stored) => {
      const requests = stored[DAPP_PENDING_KEY] && typeof stored[DAPP_PENDING_KEY] === 'object' ? stored[DAPP_PENDING_KEY] : {};
      for (const [requestId, saved] of Object.entries(requests)) {
        const requestMap = pendingDappMaps[saved?.kind];
        if (!requestMap || saved.invalidated || invalidatedDappRequestIds.has(requestId) || requestMap.has(requestId)
          || !Number.isInteger(saved.tabId) || typeof saved.origin !== 'string') continue;
        requestMap.set(requestId, {
          ...saved,
          documentGeneration: Number(saved.documentGeneration || 0),
          workerEpoch: saved.workerEpoch || dappWorkerEpoch,
          resolve: null,
          timer: null,
          lockIds: new Set(),
        });
      }
      void updatePendingDappBadge(Object.values(requests).filter((request) => !request?.invalidated).length);
      const invalidatedIds = Object.entries(requests).filter(([, request]) => request?.invalidated).map(([id]) => id);
      if (invalidatedIds.length) {
        void updatePendingDappStorage((current) => {
          const next = { ...current };
          invalidatedIds.forEach((id) => delete next[id]);
          return next;
        }).catch(() => {});
      }
    }).catch(() => {});
  }
  await pendingDappRestorePromise;
}

function isExtensionPage(sender) {
  try {
    return new URL(sender.url).origin === new URL(chrome.runtime.getURL('/')).origin;
  } catch {
    return false;
  }
}

function runDappConnectionWrite(action) {
  const task = dappConnectionWriteQueue.catch(() => {}).then(action);
  dappConnectionWriteQueue = task;
  return task;
}

function updateDappConnections(update, { allowWhileErasing = false } = {}) {
  if (walletErasing && !allowWhileErasing) return Promise.reject(new Error('The wallet is being erased.'));
  return runDappConnectionWrite(async () => {
    const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
    const current = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
      ? stored[DAPP_CONNECTIONS_KEY]
      : {};
    const next = update({ ...current });
    await chrome.storage.session.set({ [DAPP_CONNECTIONS_KEY]: next });
    return next;
  });
}

async function getDappConnections(sender) {
  if (!isExtensionPage(sender)) throw new Error('Only Poqum pages can read connected dApps.');
  await dappConnectionWriteQueue.catch(() => {});
  const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
  const connections = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
    ? stored[DAPP_CONNECTIONS_KEY]
    : {};
  return {
    connections: Object.entries(connections)
      .map(([tabId, connection]) => ({ tabId: Number(tabId), ...connection }))
      .filter((connection) => Number.isInteger(connection.tabId) && typeof connection.origin === 'string')
      .sort((a, b) => Number(b.connectedAt || 0) - Number(a.connectedAt || 0)),
  };
}

async function getDappConnection(sender) {
  if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0 || !/^https?:$/.test(new URL(sender.url).protocol)) {
    throw new Error('Poqum only accepts connection checks from a top-level web page.');
  }
  const origin = new URL(sender.url).origin;
  await dappConnectionWriteQueue.catch(() => {});
  const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
  const connections = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
    ? stored[DAPP_CONNECTIONS_KEY]
    : {};
  const connection = connections[sender.tab.id];
  if (connection?.origin !== origin || typeof connection.address !== 'string') {
    return { connected: false, accounts: [], networkId: null };
  }
  return {
    connected: true,
    accounts: [connection.address],
    networkId: connection.networkId,
    connectionId: connection.connectionId || null,
  };
}

async function getPendingDappRequest(message, sender) {
  if (!isExtensionPage(sender)) throw new Error('Only Poqum pages can read pending dApp approvals.');
  await restorePendingDappRequests();
  await pendingDappWriteQueue.catch(() => {});
  const stored = await chrome.storage.session.get(DAPP_PENDING_KEY);
  const requests = stored[DAPP_PENDING_KEY] && typeof stored[DAPP_PENDING_KEY] === 'object' ? stored[DAPP_PENDING_KEY] : {};
  const activeRequests = Object.values(requests).filter((request) => !request?.invalidated
    && !invalidatedDappRequestIds.has(request?.id));
  const pending = typeof message.requestId === 'string'
    ? activeRequests.find((request) => request.id === message.requestId)
    : activeRequests.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))[0];
  return { pending: pending ? { requestId: pending.id, kind: pending.kind } : null };
}

async function disconnectDapp(sender) {
  if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0 || !/^https?:$/.test(new URL(sender.url).protocol)) {
    throw new Error('Poqum only accepts disconnect requests from a top-level web page.');
  }
  const origin = new URL(sender.url).origin;
  let removed = null;
  await updateDappConnections((connections) => {
    if (connections[sender.tab.id]?.origin === origin) {
      removed = connections[sender.tab.id];
      delete connections[sender.tab.id];
    }
    return connections;
  });
  if (removed) await invalidateDappConnectionRequests(sender.tab.id, removed.connectionId);
  return { disconnected: true };
}

async function finishDappMessage(requestId, result) {
  return settlePendingDappRequest(pendingDappMessages, 'message', requestId, result);
}

async function finishDappPayment(requestId, result, eraseGeneration = walletEraseGeneration) {
  return runPendingDappAction('payment', requestId, async () => {
    const pending = pendingDappPayments.get(requestId);
    if (!pending) return false;
    if (result?.ok) {
      // Persist the replay pointer before clearing the pending request so a retry
      // can always recover the same signed transaction if cleanup or delivery fails.
      await persistDappPaymentResultAndClear(requestId, pending, result, eraseGeneration);
      if (pendingDappPayments.get(requestId) !== pending) return false;
      const finalResult = { ...result, delivered: typeof pending.resolve === 'function' };
      result.delivered = finalResult.delivered;
      pendingDappPayments.delete(requestId);
      pending.resolve?.(finalResult);
      return true;
    }
    return settlePendingDappRequestNow(pendingDappPayments, 'payment', requestId, result);
  });
}

async function hasSignedPaymentCommitment(requestId) {
  try {
    const stored = await chrome.storage.local.get(SIGNED_DAPP_REQUESTS_KEY);
    const signedRequests = stored[SIGNED_DAPP_REQUESTS_KEY] && typeof stored[SIGNED_DAPP_REQUESTS_KEY] === 'object'
      ? stored[SIGNED_DAPP_REQUESTS_KEY]
      : {};
    if (signedRequests[requestId]) return true;
    const locks = await getLocks();
    return Object.values(locks).some((lock) => lock.spendCommitment?.requestId === requestId
      && lock.spendCommitment.signedTransactionHex);
  } catch {
    // Keep an ambiguous request recoverable; storage failure must not discard a
    // possibly signed transaction during tab or connection cleanup.
    return true;
  }
}

async function invalidateDappConnectionRequests(tabId, connectionId) {
  await restorePendingDappRequests();
  for (const [kind, requestMap] of Object.entries(pendingDappMaps)) {
    for (const [requestId, initialPending] of requestMap) {
      const pending = requestMap.get(requestId);
      if (!pending || pending !== initialPending) continue;
      if (pending.tabId !== tabId || (connectionId && pending.connectionId !== connectionId)) continue;
      try {
        await runPendingDappAction(kind, requestId, async () => {
          const current = requestMap.get(requestId);
          if (!current || current !== pending) return;
          if (kind === 'payment' && await hasSignedPaymentCommitment(requestId)) {
            current.requesterUnavailable = true;
            current.resolve?.({ ok: false, error: 'The site disconnected after signing. The exact signed transaction remains saved in Poqum.' });
            current.resolve = null;
            current.response = null;
            return;
          }
          const settled = await settlePendingDappRequestNow(requestMap, kind, requestId, {
            ok: false,
            error: 'This site disconnected from Poqum while the request was pending.',
          });
          if (settled && Number.isInteger(current.windowId)) chrome.windows?.remove?.(current.windowId).catch(() => {});
        });
      } catch {
        // The connection check still prevents the approval from being accepted.
      }
    }
  }
}

async function requestDappPayment(message, sender) {
  const origin = new URL(sender.url).origin;
  const clientRequestId = typeof message.idempotencyKey === 'string' ? message.idempotencyKey : message.requestId;
  if (typeof clientRequestId !== 'string' || !/^[\w.-]{1,128}$/.test(clientRequestId)) throw new Error('The payment request ID is invalid.');
  const admissionKey = dappPaymentResultKey(origin, clientRequestId);
  const admitted = pendingDappPaymentAdmissions.get(admissionKey);
  if (admitted) {
    await admitted.ready;
    return requestDappPayment(message, sender);
  }
  let releaseReady;
  const admission = { ready: new Promise((resolve) => { releaseReady = resolve; }) };
  pendingDappPaymentAdmissions.set(admissionKey, admission);
  const releaseAdmission = () => {
    releaseReady();
    if (pendingDappPaymentAdmissions.get(admissionKey) === admission) pendingDappPaymentAdmissions.delete(admissionKey);
  };
  const task = requestDappPaymentOnce(message, sender, releaseAdmission);
  try {
    return await task;
  } finally {
    releaseAdmission();
  }
}

async function requestDappPaymentOnce(message, sender, releaseAdmission) {
  if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0 || !/^https?:$/.test(new URL(sender.url).protocol)) {
    throw new Error('Poqum only accepts payment requests from a top-level web page.');
  }
  const documentGeneration = dappDocumentGenerations.get(sender.tab.id) || 0;
  await restorePendingDappRequests();
  const clientRequestId = typeof message.idempotencyKey === 'string' ? message.idempotencyKey : message.requestId;
  if (typeof clientRequestId !== 'string' || !/^[\w.-]{1,128}$/.test(clientRequestId)) throw new Error('The payment request ID is invalid.');
  const submittedAddress = typeof message.address === 'string' ? message.address.trim() : '';
  const amountText = typeof message.amountSats === 'string' ? message.amountSats : String(message.amountSats ?? '');
  if (!submittedAddress || submittedAddress.length > 128 || !/^\d{1,15}$/.test(amountText)) throw new Error('Enter one recipient address and a whole-sat amount.');
  const amountSats = BigInt(amountText);
  if (amountSats < 1n || amountSats > 2_100_000_000_000_000n) throw new Error('Payment amount is outside the supported Bitcoin range.');
  const origin = new URL(sender.url).origin;
  await dappConnectionWriteQueue.catch(() => {});
  const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
  const connections = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
    ? stored[DAPP_CONNECTIONS_KEY]
    : {};
  const connection = connections[sender.tab.id];
  if (connection?.origin !== origin) throw new Error('Connect this site to Poqum before requesting a payment.');
  const networkId = connection.networkId === 'mainnet' ? 'mainnet' : 'testnet4';
  if (!isValidSegwitAddress(submittedAddress, networkId)) {
    throw new Error(`Enter a valid ${networkId === 'mainnet' ? 'Mainnet' : 'Testnet 4'} SegWit recipient address.`);
  }
  const address = canonicalDappPaymentAddress(submittedAddress, networkId);
  if (message.networkId && message.networkId !== networkId) throw new Error('The payment network does not match the connected Poqum network.');
  const existingEntry = [...pendingDappPayments.entries()].find(([, pending]) =>
    pending.clientRequestId === clientRequestId && pending.origin === origin);
  const existingRequestId = existingEntry?.[0];
  const existingRequest = existingEntry?.[1];
  const deliveredResult = await findDappPaymentResult(sender, clientRequestId, {
    address: submittedAddress, amountSats: Number(amountSats), networkId: typeof message.networkId === 'string' ? message.networkId : null,
  });
  if (deliveredResult) {
    if (existingRequestId) await finishDappPayment(existingRequestId, deliveredResult);
    releaseAdmission();
    return deliveredResult;
  }
  if (existingRequest) {
    if (existingRequest.tabId !== sender.tab.id) {
      throw new Error('This payment key is already awaiting approval in another tab. Return to that tab or use a new key.');
    }
    if ((existingRequest.connectionId && existingRequest.connectionId !== connection.connectionId)
      || existingRequest.address !== address
      || existingRequest.amountSats !== Number(amountSats)
      || (message.networkId && existingRequest.networkId !== message.networkId)) {
      throw new Error('This idempotencyKey is already being reviewed for a different payment or connection.');
    }
    releaseAdmission();
    return existingRequest.response || waitForPendingDappRequest(existingRequest);
  }
  if ([...pendingDappPayments.values()].some((pending) => pending.tabId === sender.tab.id)) {
    throw new Error('A payment request is already open for this tab.');
  }

  const requestId = crypto.randomUUID();
  let resolveRequest;
  const response = new Promise((resolve) => { resolveRequest = resolve; });
  const pending = {
    origin,
    tabId: sender.tab.id,
    networkId,
    address,
    amountSats: Number(amountSats),
    clientRequestId,
    documentGeneration,
    workerEpoch: dappWorkerEpoch,
    documentId: typeof sender.documentId === 'string' ? sender.documentId : null,
    connectionId: connection.connectionId || null,
    resolve: resolveRequest,
    response,
    windowId: null,
    createdAt: Date.now(),
  };
  pendingDappPayments.set(requestId, pending);
  await persistNewPendingDappRequest(pendingDappPayments, 'payment', requestId, pending);
  releaseAdmission();
  if ((dappDocumentGenerations.get(sender.tab.id) || 0) !== documentGeneration
    || pendingDappPayments.get(requestId) !== pending) {
    await finishDappPayment(requestId, { ok: false, error: 'The requesting page was closed or navigated away.' });
    return response;
  }
  try {
    const window = await chrome.windows.create({
      url: chrome.runtime.getURL(`dapp-payment.html?request=${encodeURIComponent(requestId)}`),
      type: 'popup',
      width: 380,
      height: 640,
      focused: true,
    });
    if ((dappDocumentGenerations.get(sender.tab.id) || 0) !== documentGeneration
      || pendingDappPayments.get(requestId) !== pending) {
      chrome.windows?.remove?.(window.id).catch(() => {});
      await finishDappPayment(requestId, { ok: false, error: 'The requesting page was closed or navigated away.' });
      return response;
    }
    pending.windowId = window.id;
    await setPendingDappWindow(requestId, window.id);
  } catch {
    pending.windowId = null;
    await setPendingDappWindow(requestId, null);
  }
  return response;
}

function dappPaymentPage(sender, requestId) {
  try {
    const senderUrl = new URL(sender.url);
    const paymentUrl = new URL(chrome.runtime.getURL('dapp-payment.html'));
    return senderUrl.origin === paymentUrl.origin && senderUrl.pathname === paymentUrl.pathname
      && senderUrl.searchParams.get('request') === requestId;
  } catch {
    return false;
  }
}

async function getDappPaymentDetails(message, sender) {
  await restorePendingDappRequests();
  if (!dappPaymentPage(sender, message.requestId)) throw new Error('Only this Poqum payment review can read the pending request.');
  const pending = pendingDappPayments.get(message.requestId);
  if (!pending) throw new Error('This payment request has expired.');
  const state = await walletState();
  if (!state.unlocked) return { origin: pending.origin, networkId: pending.networkId, address: pending.address, amountSats: pending.amountSats };
  const locks = await getLocks();
  const commitment = Object.values(locks).find((lock) => lock.spendCommitment?.requestId === message.requestId
    && lock.spendCommitment.signedTransactionHex);
  return {
    origin: pending.origin, networkId: pending.networkId, address: pending.address, amountSats: pending.amountSats,
    ...(commitment ? {
      signedTxid: commitment.spendCommitment.txid,
      signedTransactionHex: commitment.spendCommitment.signedTransactionHex,
      commitmentLockIds: Object.values(locks).filter((lock) => lock.spendCommitment?.txid === commitment.spendCommitment.txid).map((lock) => lock.id),
    } : {}),
  };
}

async function completeDappPayment(message, sender) {
  const eraseGeneration = walletEraseGeneration;
  await restorePendingDappRequests();
  if (!dappPaymentPage(sender, message.requestId)) throw new Error('Only this Poqum payment review can complete the request.');
  const txid = typeof message.txid === 'string' && /^[0-9a-f]{64}$/i.test(message.txid) ? message.txid.toLowerCase() : null;
  if (!txid) throw new Error('Poqum returned an invalid transaction ID.');
  const signedTransactionHex = typeof message.signedTransactionHex === 'string'
    && message.signedTransactionHex.length >= 100
    && message.signedTransactionHex.length <= 1_000_000
    && message.signedTransactionHex.length % 2 === 0
    && /^[0-9a-f]+$/i.test(message.signedTransactionHex)
    ? message.signedTransactionHex.toLowerCase()
    : null;
  if (!signedTransactionHex) throw new Error('Poqum returned an invalid signed transaction.');
  return runDappConnectionWrite(async () => {
    const pending = pendingDappPayments.get(message.requestId);
    if (!pending) throw new Error('This payment request has expired.');
    const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
    const connections = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
      ? stored[DAPP_CONNECTIONS_KEY]
      : {};
    const connection = connections[pending.tabId];
    if (connection?.origin !== pending.origin || (pending.connectionId && connection.connectionId !== pending.connectionId)) {
      throw new Error('This site is no longer connected to Poqum. The signed transaction remains saved in the wallet.');
    }
    const locks = await getLocks();
    const commitment = Object.values(locks).find((lock) => lock.spendCommitment?.requestId === message.requestId
      && lock.spendCommitment.txid === txid
      && lock.spendCommitment.signedTransactionHex === signedTransactionHex);
    if (!commitment) throw new Error('This signed payment is not recorded in the wallet. Sign it again before returning it to the site.');
    const completion = { ok: true, txid, signedTransactionHex };
    if (!await finishDappPayment(message.requestId, completion, eraseGeneration)) throw new Error('This payment request has expired.');
    closePendingApprovalWindowFromWalletSurface(pending, sender);
    return { completed: true, delivered: Boolean(completion.delivered) };
  });
}

async function rejectDappPayment(message, sender) {
  await restorePendingDappRequests();
  if (!dappPaymentPage(sender, message.requestId)) throw new Error('Only this Poqum payment review can reject the request.');
  return runPendingDappAction('payment', message.requestId, async () => {
    const pending = pendingDappPayments.get(message.requestId);
    if (!pending) throw new Error('This payment request has expired.');
    const committed = await hasSignedPaymentCommitment(message.requestId);
    if (committed) throw new Error('This payment already has a signed transaction. Return that exact transaction to the site or keep this request open for recovery.');
    if (!await settlePendingDappRequestNow(pendingDappPayments, 'payment', message.requestId, { ok: false, error: 'You declined the payment request.' })) {
      throw new Error('This payment request has expired.');
    }
    closePendingApprovalWindowFromWalletSurface(pending, sender);
    return { rejected: true };
  });
}

async function requestDappMessage(message, sender) {
  if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0 || !/^https?:$/.test(new URL(sender.url).protocol)) {
    throw new Error('Poqum only accepts message requests from a top-level web page.');
  }
  if (typeof message.message !== 'string' || message.message.length === 0 || message.message.length > 4096
    || new TextEncoder().encode(message.message).length > 4096) {
    throw new Error('The message must contain between 1 byte and 4 KB.');
  }
  const documentGeneration = dappDocumentGenerations.get(sender.tab.id) || 0;
  await restorePendingDappRequests();
  const existingRequest = [...pendingDappMessages.values()].find((pending) => pending.tabId === sender.tab.id
    && pending.clientRequestId === message.requestId && pending.origin === new URL(sender.url).origin);
  if (existingRequest) return waitForPendingDappRequest(existingRequest);
  const origin = new URL(sender.url).origin;
  await dappConnectionWriteQueue.catch(() => {});
  const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
  const connections = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
    ? stored[DAPP_CONNECTIONS_KEY]
    : {};
  const connection = connections[sender.tab.id];
  if (connection?.origin !== origin) throw new Error('Connect this site to Poqum before asking it to sign a message.');
  if ([...pendingDappMessages.values()].some((pending) => pending.tabId === sender.tab.id)) {
    throw new Error('A message request is already open for this tab.');
  }

  const requestId = crypto.randomUUID();
  let resolveRequest;
  const response = new Promise((resolve) => { resolveRequest = resolve; });
  const pending = {
    origin,
    tabId: sender.tab.id,
    networkId: ['mainnet', 'testnet4'].includes(connection.networkId) ? connection.networkId : 'testnet4',
    message: message.message,
    clientRequestId: message.requestId,
    documentGeneration,
    workerEpoch: dappWorkerEpoch,
    documentId: typeof sender.documentId === 'string' ? sender.documentId : null,
    connectionId: connection.connectionId || null,
    resolve: resolveRequest,
    windowId: null,
    createdAt: Date.now(),
  };
  pendingDappMessages.set(requestId, pending);
  await persistNewPendingDappRequest(pendingDappMessages, 'message', requestId, pending);
  if ((dappDocumentGenerations.get(sender.tab.id) || 0) !== documentGeneration
    || pendingDappMessages.get(requestId) !== pending) {
    await finishDappMessage(requestId, { ok: false, error: 'The requesting page was closed or navigated away.' });
    return response;
  }
  try {
    const window = await chrome.windows.create({
      url: chrome.runtime.getURL(`dapp-approval.html?request=${encodeURIComponent(requestId)}&type=message`),
      type: 'popup',
      width: 380,
      height: 600,
      focused: true,
    });
    if ((dappDocumentGenerations.get(sender.tab.id) || 0) !== documentGeneration
      || pendingDappMessages.get(requestId) !== pending) {
      chrome.windows?.remove?.(window.id).catch(() => {});
      await finishDappMessage(requestId, { ok: false, error: 'The requesting page was closed or navigated away.' });
      return response;
    }
    pending.windowId = window.id;
    await setPendingDappWindow(requestId, window.id);
  } catch {
    pending.windowId = null;
    await setPendingDappWindow(requestId, null);
  }
  return response;
}

async function getDappMessageDetails(message, sender) {
  await restorePendingDappRequests();
  if (!dappApprovalPage(sender)) throw new Error('Only the Poqum approval page can read a pending message request.');
  const pending = pendingDappMessages.get(message.requestId);
  if (!pending) throw new Error('This message request has expired.');
  return { origin: pending.origin, networkId: pending.networkId, message: pending.message };
}

async function approveDappMessage(message, sender) {
  await restorePendingDappRequests();
  if (!dappApprovalPage(sender)) throw new Error('Only the Poqum approval page can sign a message.');
  return runDappConnectionWrite(async () => {
    const pending = pendingDappMessages.get(message.requestId);
    if (!pending) throw new Error('This message request has expired.');
    const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
    const connections = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
      ? stored[DAPP_CONNECTIONS_KEY]
      : {};
    const connection = connections[pending.tabId];
    if (connection?.origin !== pending.origin || (pending.connectionId && connection.connectionId !== pending.connectionId)) {
      throw new Error('This site is no longer connected to Poqum.');
    }
    if (typeof pending.resolve !== 'function') {
      throw new Error('Return to the requesting dApp tab and retry before approving this message.');
    }
    const wallet = await readWallet();
    if (!wallet.seed) throw new Error('This wallet has no recovery keyring for its separate identity key.');
    const signed = signIdentityMessage(wallet.seed, pending.networkId, pending.message);
    const signature = toBase64(signed.signatureBytes);
    signed.signatureBytes.fill(0);
    if (pendingDappMessages.get(message.requestId) !== pending) throw new Error('This message request has expired.');
    if (!await finishDappMessage(message.requestId, { ok: true, signature, address: signed.address, type: 'ecdsa' })) {
      throw new Error('This message request has expired.');
    }
    closePendingApprovalWindowFromWalletSurface(pending, sender);
    return { signed: true };
  });
}

async function rejectDappMessage(message, sender) {
  await restorePendingDappRequests();
  if (!dappApprovalPage(sender)) throw new Error('Only the Poqum approval page can reject a message request.');
  const pending = pendingDappMessages.get(message.requestId);
  if (!await finishDappMessage(message.requestId, { ok: false, error: 'You declined the message signature.' })) {
    throw new Error('This message request has expired.');
  }
  closePendingApprovalWindowFromWalletSurface(pending, sender);
  return { rejected: true };
}

async function disconnectDappFromWallet(message, sender) {
  if (!isExtensionPage(sender)) throw new Error('Only Poqum pages can disconnect connected sites.');
  const tabId = Number(message.tabId);
  const expectedConnectionId = typeof message.connectionId === 'string' ? message.connectionId : '';
  if (!Number.isInteger(tabId) || !expectedConnectionId) throw new Error('Refresh the connected site details and try again.');
  let removed = null;
  await updateDappConnections((current) => {
    if (current[tabId]?.connectionId === expectedConnectionId) {
      removed = current[tabId];
      delete current[tabId];
    }
    return current;
  });
  if (!removed) return { disconnected: false };
  await invalidateDappConnectionRequests(tabId, expectedConnectionId);
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'pq-wallet:dapp-disconnect-from-wallet',
      origin: removed.origin,
      connectionId: expectedConnectionId,
    });
  } catch {
    // Revocation is already saved; page notification is best effort.
  }
  return { disconnected: true };
}

async function removeDappConnection(tabId, expectedConnectionId = null) {
  let removed = null;
  await updateDappConnections((connections) => {
    const current = connections[tabId];
    if (current && (!expectedConnectionId || current.connectionId === expectedConnectionId)) {
      removed = current;
      delete connections[tabId];
    }
    return connections;
  });
  return removed;
}

async function retryPendingDappCleanup(requestId, attempt = 0) {
  try {
    await clearPendingDappRequest(requestId);
    invalidatedDappRequestIds.delete(requestId);
  } catch {
    setTimeout(() => { void retryPendingDappCleanup(requestId, attempt + 1); }, Math.min(250 * (2 ** attempt), 30_000));
  }
}

async function abandonDappRequestsForTab(tabId, invalidatedGeneration, invalidatedDocumentId = null, documentGone = false) {
  await restorePendingDappRequests();
  for (const [kind, requestMap] of Object.entries(pendingDappMaps)) {
    for (const [requestId, pending] of requestMap) {
      if (pending.tabId !== tabId) continue;
      const restoredFromPreviousWorker = pending.workerEpoch !== dappWorkerEpoch;
      const documentChanged = documentGone || (typeof invalidatedDocumentId === 'string'
        ? typeof pending.documentId === 'string'
          ? pending.documentId !== invalidatedDocumentId
          : restoredFromPreviousWorker || pending.documentGeneration < invalidatedGeneration
        : restoredFromPreviousWorker || pending.documentGeneration < invalidatedGeneration);
      if (!documentChanged) continue;
      const windowId = pending.windowId;
      try {
        await runPendingDappAction(kind, requestId, async () => {
          const current = requestMap.get(requestId);
          if (!current || current !== pending) return;
          if (kind === 'payment' && await hasSignedPaymentCommitment(requestId)) {
            current.requesterUnavailable = true;
            current.resolve?.({ ok: false, error: 'The page changed after signing. The exact signed transaction remains saved in Poqum.' });
            current.resolve = null;
            current.response = null;
            return;
          }
          const settled = await settlePendingDappRequestNow(requestMap, kind, requestId, {
            ok: false,
            error: 'The requesting page was closed or navigated away.',
          });
          if (settled && Number.isInteger(windowId)) chrome.windows?.remove?.(windowId).catch(() => {});
        });
      } catch {
        // Navigation invalidates the approval even if session storage is temporarily unavailable.
        if (requestMap.get(requestId) === pending) {
          requestMap.delete(requestId);
          invalidatedDappRequestIds.add(requestId);
          pending.resolve?.({ ok: false, error: 'The requesting page was closed or navigated away.' });
          if (Number.isInteger(windowId)) chrome.windows?.remove?.(windowId).catch(() => {});
          void updatePendingDappStorage((requests) => requests[requestId]
            ? { ...requests, [requestId]: { ...requests[requestId], invalidated: true } }
            : requests).catch(() => {});
          void retryPendingDappCleanup(requestId);
        }
      }
    }
  }
}

chrome.tabs?.onRemoved?.addListener((tabId) => {
  const invalidatedGeneration = (dappDocumentGenerations.get(tabId) || 0) + 1;
  dappDocumentGenerations.set(tabId, invalidatedGeneration);
  removeDappConnection(tabId).catch(() => {});
  abandonDappRequestsForTab(tabId, invalidatedGeneration, null, true).catch(() => {});
});

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    const invalidatedGeneration = (dappDocumentGenerations.get(tabId) || 0) + 1;
    dappDocumentGenerations.set(tabId, invalidatedGeneration);
    abandonDappRequestsForTab(tabId, invalidatedGeneration, changeInfo.documentId).catch(() => {});
  }
  if (changeInfo.url) {
    chrome.storage.session.get(DAPP_CONNECTIONS_KEY).then((stored) => {
      const connection = stored[DAPP_CONNECTIONS_KEY]?.[tabId];
      let nextOrigin = '';
      try { nextOrigin = new URL(changeInfo.url).origin; } catch { /* Non-web navigation. */ }
      if (connection && connection.origin !== nextOrigin && typeof connection.connectionId === 'string') {
        removeDappConnection(tabId, connection.connectionId)
          .then((removed) => removed && invalidateDappConnectionRequests(tabId, connection.connectionId))
          .catch(() => {});
      }
    }).catch(() => {});
  }
});

function dappApprovalPage(sender) {
  try {
    const senderUrl = new URL(sender.url);
    const approvalUrl = new URL(chrome.runtime.getURL('dapp-approval.html'));
    return senderUrl.origin === approvalUrl.origin && senderUrl.pathname === approvalUrl.pathname;
  } catch {
    return false;
  }
}

function closePendingApprovalWindowFromWalletSurface(pending, sender) {
  if (!Number.isInteger(pending?.windowId)) return;
  try {
    if (new URL(sender.url).searchParams.get('surface') !== 'extension') return;
    chrome.windows?.remove?.(pending.windowId).catch(() => {});
  } catch {
    // The approval window may already be closed.
  }
}

function isFreshDappAddress(lock, networkId) {
  return Boolean(lock?.address && lock.networkId === networkId && !lock.spentBy && !lock.lock?.spent_by
    && !lock.spendCommitment
    && Number(lock.balance?.confirmed || 0) + Number(lock.balance?.unconfirmed || 0) === 0);
}

async function requestDappConnection(message, sender) {
  if (!Number.isInteger(sender.tab?.id) || sender.frameId !== 0 || !/^https?:$/.test(new URL(sender.url).protocol)) {
    throw new Error('Poqum only accepts connection requests from a top-level web page.');
  }
  if (typeof message.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(message.requestId)) {
    throw new Error('The dApp connection request is invalid.');
  }
  const documentGeneration = dappDocumentGenerations.get(sender.tab.id) || 0;
  await restorePendingDappRequests();
  const existingRequest = [...pendingDappConnections.values()].find((pending) => pending.tabId === sender.tab.id
    && pending.clientRequestId === message.requestId && pending.origin === new URL(sender.url).origin);
  if (existingRequest) return waitForPendingDappRequest(existingRequest);
  if ([...pendingDappConnections.values()].some((pending) => pending.tabId === sender.tab.id)) {
    throw new Error('A Poqum connection request is already open for this tab.');
  }

  const requestId = crypto.randomUUID();
  const origin = new URL(sender.url).origin;
  let resolveRequest;
  const response = new Promise((resolve) => { resolveRequest = resolve; });
  const pending = {
    origin,
    tabId: sender.tab.id,
    clientRequestId: message.requestId,
    documentGeneration,
    workerEpoch: dappWorkerEpoch,
    documentId: typeof sender.documentId === 'string' ? sender.documentId : null,
    resolve: resolveRequest,
    windowId: null,
    createdAt: Date.now(),
    lockIds: new Set(),
    networkId: null,
  };
  pendingDappConnections.set(requestId, pending);
  await persistNewPendingDappRequest(pendingDappConnections, 'connect', requestId, pending);
  if ((dappDocumentGenerations.get(sender.tab.id) || 0) !== documentGeneration
    || pendingDappConnections.get(requestId) !== pending) {
    await finishDappConnection(requestId, { ok: false, error: 'The requesting page was closed or navigated away.' });
    return response;
  }

  try {
    const window = await chrome.windows.create({
      url: chrome.runtime.getURL(`dapp-approval.html?request=${encodeURIComponent(requestId)}`),
      type: 'popup',
      width: 380,
      height: 600,
      focused: true,
    });
    if ((dappDocumentGenerations.get(sender.tab.id) || 0) !== documentGeneration
      || pendingDappConnections.get(requestId) !== pending) {
      chrome.windows?.remove?.(window.id).catch(() => {});
      await finishDappConnection(requestId, { ok: false, error: 'The requesting page was closed or navigated away.' });
      return response;
    }
    pending.windowId = window.id;
    await setPendingDappWindow(requestId, window.id);
  } catch {
    pending.windowId = null;
    await setPendingDappWindow(requestId, null);
  }
  return response;
}

async function finishDappConnection(requestId, result) {
  return settlePendingDappRequest(pendingDappConnections, 'connect', requestId, result);
}

chrome.windows?.onRemoved?.addListener((windowId) => {
  // Closing an approval window leaves the request pending for the toolbar fallback.
  for (const [requestId, pending] of pendingDappConnections) {
    if (pending.windowId === windowId) {
      pending.windowId = null;
      void setPendingDappWindow(requestId, null);
    }
  }
  for (const [requestId, pending] of pendingDappMessages) {
    if (pending.windowId === windowId) {
      pending.windowId = null;
      void setPendingDappWindow(requestId, null);
    }
  }
  for (const [requestId, pending] of pendingDappPayments) {
    if (pending.windowId === windowId) {
      pending.windowId = null;
      void setPendingDappWindow(requestId, null);
    }
  }
});

async function getDappConnectDetails(message, sender) {
  await restorePendingDappRequests();
  if (!dappApprovalPage(sender)) throw new Error('Only the Poqum approval page can read a pending dApp request.');
  const pending = pendingDappConnections.get(message.requestId);
  if (!pending) throw new Error('This connection request has expired.');
  const stored = await chrome.storage.local.get(RECOVERY_NETWORK_KEY);
  const networkId = ['mainnet', 'testnet4'].includes(stored[RECOVERY_NETWORK_KEY]) ? stored[RECOVERY_NETWORK_KEY] : 'testnet4';
  const state = await walletState();
  if (!state.unlocked) return { origin: pending.origin, networkId, accounts: [], unlocked: false };
  const locks = await getLocks();
  const accounts = Object.values(locks)
    .filter((lock) => isFreshDappAddress(lock, networkId))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .map((lock) => ({ id: lock.id, address: lock.address, label: lock.label || 'PQSB vault' }));
  pending.lockIds = new Set(accounts.map((account) => account.id));
  pending.networkId = networkId;
  return { origin: pending.origin, networkId, accounts, unlocked: true };
}

async function approveDappConnection(message, sender) {
  await restorePendingDappRequests();
  if (!dappApprovalPage(sender)) throw new Error('Only the Poqum approval page can approve a dApp connection.');
  const pending = pendingDappConnections.get(message.requestId);
  if (!pending) throw new Error('This connection request has expired.');
  const currentGeneration = dappDocumentGenerations.get(pending.tabId);
  if (pending.workerEpoch === dappWorkerEpoch && typeof currentGeneration === 'number' && currentGeneration !== pending.documentGeneration) {
    throw new Error('The requesting page changed. Ask it to reconnect before approving.');
  }
  const lockId = message.lockId;
  if (typeof lockId !== 'string' || !pending.lockIds.has(lockId)) throw new Error('Choose a fresh receiving address shown in this request.');
  const lock = (await getLocks())[lockId];
  if (!isFreshDappAddress(lock, pending.networkId)) {
    throw new Error('That receiving address is no longer available. Close this request and try again.');
  }
  if (pendingDappConnections.get(message.requestId) !== pending) throw new Error('This connection request has expired.');
  const connectionId = crypto.randomUUID();
  let previousConnection = null;
  await updateDappConnections((connections) => {
    previousConnection = connections[pending.tabId] || null;
    connections[pending.tabId] = {
      connectionId,
      origin: pending.origin,
      networkId: pending.networkId,
      address: lock.address,
      connectedAt: Date.now(),
    };
    return connections;
  });
  if (pendingDappConnections.get(message.requestId) !== pending) {
    await updateDappConnections((connections) => {
      if (connections[pending.tabId]?.connectionId === connectionId) {
        if (previousConnection) connections[pending.tabId] = previousConnection;
        else delete connections[pending.tabId];
      }
      return connections;
    });
    throw new Error('The site changed while the connection request was open.');
  }
  try {
    if (!await finishDappConnection(message.requestId, {
      ok: true,
      accounts: [lock.address],
      networkId: lock.networkId,
      connectionId,
    })) {
      throw new Error('This connection request has expired.');
    }
    closePendingApprovalWindowFromWalletSurface(pending, sender);
  } catch (error) {
    await updateDappConnections((connections) => {
      if (connections[pending.tabId]?.connectionId === connectionId) {
        if (previousConnection) connections[pending.tabId] = previousConnection;
        else delete connections[pending.tabId];
      }
      return connections;
    });
    throw error;
  }
  return { connected: true };
}

async function rejectDappConnection(message, sender) {
  await restorePendingDappRequests();
  if (!dappApprovalPage(sender)) throw new Error('Only the Poqum approval page can reject a dApp connection.');
  const pending = pendingDappConnections.get(message.requestId);
  if (!pending) throw new Error('This connection request has expired.');
  if (!await finishDappConnection(message.requestId, { ok: false, error: 'You declined the connection request.' })) {
    throw new Error('This connection request has expired.');
  }
  closePendingApprovalWindowFromWalletSurface(pending, sender);
  return { rejected: true };
}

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
  const signedDappRequests = Object.fromEntries(Object.values(wallet.vaults || {})
    .map((lock) => lock.spendCommitment)
    .filter((commitment) => typeof commitment?.requestId === 'string'
      && typeof commitment.signedTransactionHex === 'string')
    .map((commitment) => [commitment.requestId, {
      txid: commitment.txid,
      signedAt: commitment.signedAt,
      origin: commitment.origin,
      clientRequestId: commitment.clientRequestId,
      destination: commitment.destination,
      amountSats: commitment.amountSats,
      networkId: commitment.networkId,
    }]));
  await chrome.storage.local.set({
    [WALLET_KEY]: { ...config, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) },
    [SIGNED_DAPP_REQUESTS_KEY]: signedDappRequests,
  });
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
  if (walletErasing) throw new Error('Wallet erase is already in progress.');
  walletErasing = true;
  walletEraseGeneration += 1;
  const task = lockWriteQueue.then(async () => {
    cachedPassphrase = null;
    cachedKey = null;
    await pendingDappWriteQueue.catch(() => {});
    await chrome.storage.local.remove([WALLET_KEY, LOCKS_KEY, HISTORY_KEY, SNAPSHOT_KEY, SIGNED_DAPP_REQUESTS_KEY, DAPP_PAYMENT_RESULTS_KEY]);
    await updateDappConnections(() => ({}), { allowWhileErasing: true });
    await chrome.storage.session.remove([SESSION_KEY, DAPP_PENDING_KEY]);
    for (const requestMap of Object.values(pendingDappMaps)) {
      for (const [requestId, pending] of requestMap) {
        requestMap.delete(requestId);
        pending.resolve?.({ ok: false, error: 'The wallet was erased while this request was pending.' });
        if (Number.isInteger(pending.windowId)) chrome.windows?.remove?.(pending.windowId).catch(() => {});
      }
    }
    await updatePendingDappBadge(0);
    return { erased: true };
  });
  const guardedTask = task.finally(() => { walletErasing = false; });
  lockWriteQueue = guardedTask.catch(() => {});
  return guardedTask;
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
    if (lock.spendCommitment) throw new Error('One of the selected PQSB vaults is committed to a previously signed transaction.');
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

async function markSpendSigned(message, sender) {
  if (!isExtensionPage(sender)) throw new Error('Only Poqum pages can record a signed spend.');
  if (typeof message.requestId === 'string') await restorePendingDappRequests();
  const lockIds = Array.isArray(message.lockIds) ? message.lockIds : [];
  const txid = typeof message.txid === 'string' && /^[0-9a-f]{64}$/i.test(message.txid) ? message.txid.toLowerCase() : null;
  const signedTransactionHex = typeof message.signedTransactionHex === 'string'
    && message.signedTransactionHex.length >= 100
    && message.signedTransactionHex.length <= 1_000_000
    && message.signedTransactionHex.length % 2 === 0
    && /^[0-9a-f]+$/i.test(message.signedTransactionHex)
    ? message.signedTransactionHex.toLowerCase()
    : null;
  if (!txid || !signedTransactionHex || lockIds.length < 1 || lockIds.length > 16
    || new Set(lockIds).size !== lockIds.length || lockIds.some((id) => typeof id !== 'string')) {
    throw new Error('Invalid signed spend commitment.');
  }
  const recordCommitment = async () => {
    const pendingRequest = typeof message.requestId === 'string' ? pendingDappPayments.get(message.requestId) : null;
    if (message.requestId && !pendingRequest) throw new Error('This dApp payment request has expired.');
    if (pendingRequest) {
      const stored = await chrome.storage.session.get(DAPP_CONNECTIONS_KEY);
      const connections = stored[DAPP_CONNECTIONS_KEY] && typeof stored[DAPP_CONNECTIONS_KEY] === 'object'
        ? stored[DAPP_CONNECTIONS_KEY]
        : {};
      const connection = connections[pendingRequest.tabId];
      if (connection?.origin !== pendingRequest.origin
        || (pendingRequest.connectionId && connection.connectionId !== pendingRequest.connectionId)) {
        throw new Error('This site is no longer connected to Poqum. Reconnect before signing its payment.');
      }
    }
    return updateLocks((locks) => {
    if (typeof message.requestId === 'string') {
      const reusable = reusableDappPaymentCommitment(Object.entries(locks), {
        requestId: message.requestId, lockIds, txid, signedTransactionHex,
      });
      if (reusable) return reusable;
    }
    const selected = lockIds.map((id) => locks[id]);
    if (selected.some((lock) => !lock)) throw new Error('A signed PQSB vault was not found in this extension profile.');
    if (selected.some((lock) => (lock.spentBy || lock.lock?.spent_by)
      && (lock.spentBy || lock.lock?.spent_by) !== txid)) throw new Error('One of these PQSB vaults was already spent by a different transaction.');
    const existing = selected.map((lock) => lock.spendCommitment);
    if (existing.some((commitment) => commitment && (commitment.txid !== txid
      || commitment.signedTransactionHex && commitment.signedTransactionHex !== signedTransactionHex))) {
      throw new Error('One of these vaults is already committed to a different signed transaction.');
    }
    const signedAt = existing.find((commitment) => commitment?.signedAt)?.signedAt || new Date().toISOString();
    const state = existing.some((commitment) => commitment?.state === 'broadcast') ? 'broadcast' : 'signed';
    selected.forEach((lock, index) => {
      lock.spendCommitment = {
        ...(lock.spendCommitment || {}),
        txid,
        state,
        requestId: typeof message.requestId === 'string' ? message.requestId : lock.spendCommitment?.requestId || null,
        clientRequestId: pendingRequest?.clientRequestId || lock.spendCommitment?.clientRequestId || null,
        tabId: pendingRequest?.tabId ?? lock.spendCommitment?.tabId ?? null,
        origin: pendingRequest?.origin || lock.spendCommitment?.origin || null,
        networkId: ['mainnet', 'testnet4'].includes(message.networkId) ? message.networkId : lock.networkId,
        destination: typeof message.destination === 'string' ? message.destination.slice(0, 128).toLowerCase() : lock.spendCommitment?.destination || null,
        amountSats: Number.isSafeInteger(Number(message.amountSats)) && Number(message.amountSats) > 0
          ? Number(message.amountSats) : lock.spendCommitment?.amountSats ?? null,
        feeSats: Number.isSafeInteger(Number(message.feeSats)) && Number(message.feeSats) >= 0
          ? Number(message.feeSats) : lock.spendCommitment?.feeSats ?? null,
        lockIds: lockIds.slice(),
        signedAt,
        ...(index === 0 || lock.spendCommitment?.signedTransactionHex ? { signedTransactionHex } : {}),
      };
    });
    return { lockIds, txid, state };
    });
  };
  return typeof message.requestId === 'string'
    ? runPendingDappAction('payment', message.requestId, () => runDappConnectionWrite(recordCommitment))
    : recordCommitment();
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
    if (selected.some((lock) => lock.spendCommitment?.txid !== txid
      || !['signed', 'broadcast'].includes(lock.spendCommitment?.state))) {
      throw new Error('The vaults do not have a matching signed transaction commitment.');
    }
    if (selected.some((lock) => (lock.spentBy || lock.lock?.spent_by)
      && (lock.spentBy || lock.lock?.spent_by) !== txid)) {
      throw new Error('One of these PQSB vaults was already spent by a different transaction.');
    }
    const hasConfirmedStatus = typeof message.confirmed === 'boolean';
    const shouldUpgradeConfirmation = message.confirmed === true
      && selected.some((lock) => lock.spendCommitment.confirmed !== true);
    if (selected.every((lock) => lock.spendCommitment.state === 'broadcast'
      && (lock.spentBy || lock.lock?.spent_by) === txid) && !shouldUpgradeConfirmation && !hasConfirmedStatus
      && !Number.isSafeInteger(Number(message.checkedAt))) {
      return { lockIds: selected.map((lock) => lock.id), txid };
    }
    const spentAt = new Date().toISOString();
    for (const lock of selected) {
      const alreadyMarkedSpent = (lock.spentBy || lock.lock?.spent_by) === txid;
      lock.spentBy = txid;
      if (!alreadyMarkedSpent) lock.spentAt = spentAt;
      lock.lock.spent_by = txid;
      lock.spendCommitment.state = 'broadcast';
      const alreadyConfirmed = lock.spendCommitment.confirmed === true;
      const checkedAt = Number(message.checkedAt);
      if (Number.isSafeInteger(checkedAt) && checkedAt > Number(lock.spendCommitment.lastStatusCheckAt || 0)) {
        lock.spendCommitment.lastStatusCheckAt = checkedAt;
      }
      if (hasConfirmedStatus && (message.confirmed || !alreadyConfirmed)) {
        lock.spendCommitment.confirmed = message.confirmed;
        lock.spendCommitment.blockHeight = message.confirmed === true && Number.isSafeInteger(Number(message.blockHeight))
          ? Number(message.blockHeight) : 0;
        lock.spendCommitment.blockTime = message.confirmed === true && Number.isSafeInteger(Number(message.blockTime))
          ? Number(message.blockTime) : 0;
      }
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
  const task = message?.type === 'pqsb:dapp-connect'
    ? requestDappConnection(message, sender)
    : message?.type === 'pqsb:dapp-get-connection'
      ? getDappConnection(sender)
    : message?.type === 'pqsb:dapp-connect-details'
      ? getDappConnectDetails(message, sender)
      : message?.type === 'pqsb:dapp-connect-approve'
        ? approveDappConnection(message, sender)
        : message?.type === 'pqsb:dapp-connect-reject'
          ? Promise.resolve(rejectDappConnection(message, sender))
          : message?.type === 'pqsb:dapp-disconnect'
            ? disconnectDapp(sender)
            : message?.type === 'pqsb:dapp-disconnect-from-wallet'
              ? disconnectDappFromWallet(message, sender)
            : message?.type === 'pqsb:dapp-sign-message'
              ? requestDappMessage(message, sender)
              : message?.type === 'pqsb:dapp-sign-message-details'
                ? getDappMessageDetails(message, sender)
                : message?.type === 'pqsb:dapp-sign-message-approve'
                  ? approveDappMessage(message, sender)
                  : message?.type === 'pqsb:dapp-sign-message-reject'
                    ? Promise.resolve(rejectDappMessage(message, sender))
            : message?.type === 'pqsb:dapp-payment'
              ? requestDappPayment(message, sender)
              : message?.type === 'pqsb:dapp-payment-details'
                ? Promise.resolve(getDappPaymentDetails(message, sender))
                : message?.type === 'pqsb:dapp-payment-complete'
                  ? Promise.resolve(completeDappPayment(message, sender))
                  : message?.type === 'pqsb:dapp-payment-reject'
                    ? Promise.resolve(rejectDappPayment(message, sender))
            : message?.type === 'pqsb:get-dapp-connections'
              ? getDappConnections(sender)
              : message?.type === 'pqsb:get-pending-dapp-request'
                ? getPendingDappRequest(message, sender)
  : message?.type === 'pqsb:wallet-state'
    ? walletState()
    : message?.type === 'pqsb:create-wallet-password'
      ? createWalletPassword(message)
      : message?.type === 'pqsb:get-onboarding-phrase'
        ? getOnboardingPhrase()
      : message?.type === 'pqsb:complete-onboarding'
        ? completeOnboarding()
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
      : message?.type === 'pqsb:mark-spend-signed'
        ? markSpendSigned(message, sender)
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

void refreshPendingDappBadge();
