import { isValidSegwitAddress } from './src/bitcoin-address.js';
import { chooseDappPaymentInputs } from './src/dapp-payment-planner.js';
import { randomIntegerBelow } from './src/secure-random.js';

const byId = (id) => document.getElementById(id);
const requestId = new URLSearchParams(location.search).get('request');
const apiBases = {
  mainnet: ['https://mempool.space/api', 'https://blockstream.info/api'],
  testnet4: ['https://mempool.space/testnet4/api', 'https://blockstream.info/testnet4/api'],
};
const sats = (value) => `${Number(value || 0).toLocaleString()} sats`;
const coinAmount = (value, networkId) => `${(Number(value) / 100_000_000).toFixed(8)} ${networkId === 'mainnet' ? 'BTC' : 'tBTC'}`;
let details = null;
let spend = null;
let feeRate = 1;
let btcUsdPrice = 0;
let siteHost = '';
let reusableChangeLock = null;
let firstPaymentToRecipient = true;
let signingStartedAt = 0;
let signingTimer = null;
let cancelRequested = false;
let walletActivityOperations = 0;
let walletActivityHeartbeat = null;

function send(message) {
  return chrome.runtime.sendMessage(message).then((response) => {
    if (!response?.ok) throw new Error(response?.error || 'The wallet request failed.');
    return response;
  });
}

function beginWalletActivity() {
  walletActivityOperations += 1;
  if (walletActivityHeartbeat) return;
  const touch = () => { void send({ type: 'pqsb:touch-wallet-session' }).catch(() => {}); };
  touch();
  walletActivityHeartbeat = setInterval(touch, 15_000);
}

function endWalletActivity() {
  walletActivityOperations = Math.max(0, walletActivityOperations - 1);
  if (walletActivityOperations || !walletActivityHeartbeat) return;
  clearInterval(walletActivityHeartbeat);
  walletActivityHeartbeat = null;
}

async function fetchJson(url, ms = 10_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ms);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`Request failed (${response.status}).`);
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error('The request took too long. Check your connection and try again.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchRecommendedFeeRate(networkId) {
  const [mempool, esplora] = apiBases[networkId];
  try {
    const fees = await fetchJson(`${mempool}/v1/fees/recommended`);
    const rate = [fees.halfHourFee, fees.hourFee].map(Number).find((value) => Number.isFinite(value) && value > 0);
    if (rate) return Math.max(1, rate);
  } catch { /* Try the independent fee endpoint below. */ }
  const fees = await fetchJson(`${esplora}/fee-estimates`);
  const rate = [fees['3'], fees['6'], fees['2'], fees['1']].map(Number).find((value) => Number.isFinite(value) && value > 0);
  if (!rate) throw new Error('Couldn’t get the network fee. Check your connection and try again.');
  return Math.max(1, rate);
}

async function fetchAddressUtxos(networkId, address) {
  let lastError;
  for (const base of apiBases[networkId]) {
    try {
      const utxos = await fetchJson(`${base}/address/${encodeURIComponent(address)}/utxo`, 20_000);
      if (!Array.isArray(utxos)) throw new Error('The explorer returned an invalid funding list.');
      return utxos.filter((utxo) => utxo?.status?.confirmed && Number.isSafeInteger(utxo.value) && utxo.value > 0
        && /^[0-9a-f]{64}$/i.test(utxo.txid || '') && Number.isSafeInteger(utxo.vout) && utxo.vout >= 0);
    } catch (error) { lastError = error; }
  }
  throw new Error(lastError?.message || 'Couldn’t check vault funds. Check your connection and try again.');
}

function compactAddress(address) {
  return address.length > 28 ? `${address.slice(0, 15)}…${address.slice(-10)}` : address;
}

function estimateWitnessBytes(lock) {
  const parsed = lock.lock || {};
  const scriptBytes = typeof parsed.script === 'string' ? Math.floor(parsed.script.length / 2) : 0;
  const slots = Array.isArray(parsed.limits) ? parsed.limits.length : 0;
  const pins = Number.isSafeInteger(parsed.pins) ? parsed.pins : 0;
  if (!scriptBytes || !slots) return 4_700;
  const sizeLength = (n) => n < 0xfd ? 1 : n <= 0xffff ? 3 : n <= 0xffff_ffff ? 5 : 9;
  const lengths = [73];
  for (let i = 0; i < slots; i += 1) {
    if (i < pins) lengths.push(32);
    lengths.push(73, 33, 73, 33, 2);
  }
  const stack = sizeLength(lengths.length) + lengths.reduce((sum, length) => sum + sizeLength(length) + length, 0);
  return stack + sizeLength(scriptBytes) + scriptBytes;
}

function estimateFee(locks) {
  const compact = (n) => n < 0xfd ? 1 : n <= 0xffff ? 3 : n <= 0xffff_ffff ? 5 : 9;
  const stripped = 4 + compact(locks.length) + locks.length * 41 + 1 + 2 * 43 + 4;
  const witness = 2 + locks.reduce((sum, lock) => sum + estimateWitnessBytes(lock), 0);
  return Math.max(1_000, Math.ceil(feeRate * Math.ceil((stripped * 4 + witness) / 4)));
}

function setNetwork(networkId) {
  const testnet = networkId !== 'mainnet';
  byId('network').classList.toggle('testnet', testnet);
  byId('network').querySelector('span').textContent = testnet ? 'Testnet 4' : 'Mainnet';
  byId('network').setAttribute('aria-label', testnet ? 'Testnet 4' : 'Mainnet');
  byId('advanced-network').textContent = testnet ? 'Testnet 4' : 'Mainnet';
}

function showReviewError(message, retry = false) {
  stopProgressTimer();
  cancelRequested = false;
  byId('heading-block').hidden = false;
  byId('error-message').textContent = message;
  byId('retry-button').hidden = !retry;
  byId('error-panel').hidden = false;
  byId('amount-block').hidden = false;
  byId('details-card').hidden = false;
  byId('warning').hidden = !firstPaymentToRecipient;
  byId('progress-panel').hidden = true;
  byId('success-panel').hidden = true;
  byId('reject-button').hidden = false;
  byId('approve-button').hidden = false;
  byId('cancel-search-button').hidden = true;
  updateApproveEnabled(false);
}

function stopProgressTimer() {
  if (signingTimer) clearInterval(signingTimer);
  signingTimer = null;
}

function updateApproveEnabled(enabled) {
  byId('approve-button').disabled = !enabled;
}

async function loadFiatPrice() {
  if (details.networkId !== 'mainnet') {
    byId('amount-fiat').textContent = '≈ $0.00 USD';
    byId('amount-fiat').hidden = false;
    return;
  }
  try {
    const stored = await chrome.storage.local.get('pq-wallet-btc-usd-cache-v1');
    const cached = stored['pq-wallet-btc-usd-cache-v1'];
    if (Number(cached?.price) > 0 && Date.now() - Number(cached.fetchedAt || 0) < 60_000) btcUsdPrice = Number(cached.price);
    if (!btcUsdPrice) {
      const price = await fetchJson('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd', 8_000);
      btcUsdPrice = Number(price?.bitcoin?.usd) || 0;
    }
    if (btcUsdPrice > 0) {
      byId('amount-fiat').textContent = `≈ $${(details.amountSats / 100_000_000 * btcUsdPrice).toFixed(2)} USD`;
      byId('amount-fiat').hidden = false;
    }
  } catch { /* Fiat value is optional; the requested sat amount remains authoritative. */ }
}

async function prepareReview() {
  beginWalletActivity();
  stopProgressTimer();
  cancelRequested = false;
  updateApproveEnabled(false);
  byId('retry-button').hidden = true;
  byId('error-panel').hidden = true;
  byId('network-fee').textContent = 'Checking…';
  byId('retry-fee').hidden = true;
  byId('vault-count-row').hidden = true;
  byId('change-address-row').hidden = true;
  byId('amount-block').hidden = false;
  byId('details-card').hidden = false;
  byId('warning').hidden = !firstPaymentToRecipient;
  byId('review-disclosure').hidden = true;
  byId('progress-panel').hidden = true;
  byId('success-panel').hidden = true;
  byId('approve-button').hidden = false;
  byId('reject-button').hidden = false;
  byId('cancel-search-button').hidden = true;
  byId('reject-button').disabled = false;
  try {
    try {
      feeRate = await fetchRecommendedFeeRate(details.networkId);
    } catch {
      byId('network-fee').textContent = 'Unavailable';
      byId('retry-fee').hidden = false;
      byId('error-panel').hidden = true;
      byId('approve-button').hidden = false;
      updateApproveEnabled(false);
      return;
    }
    const response = await send({ type: 'pqsb:get-locks' });
    const locks = Object.values(response.locks || {}).filter((lock) => lock.networkId === details.networkId);
    if (!locks.length) throw new Error('No vaults are available on this network.');
    const refreshed = await Promise.all(locks.map(async (lock) => {
      const utxos = await fetchAddressUtxos(details.networkId, lock.address);
      const result = await send({ type: 'pqsb:update-lock-state', lockId: lock.id, confirmedUtxos: utxos });
      if (!result?.ok) throw new Error(result?.error || 'Could not refresh a vault output.');
      return { ...lock, confirmedUtxos: utxos };
    }));
    const plan = chooseDappPaymentInputs(refreshed, details.amountSats, {
      estimateFee,
      supportsMulti: (lock) => Number(lock.signatureVersion || lock.lock?.signatureVersion || 1) === 2
        && Number(lock.lock?.sighashType || 1) === 0x81,
    });
    if (plan.fee > 20_000) throw new Error('The network fee is too high for this payment right now. Try again later.');
    const changeSats = plan.total - details.amountSats - plan.fee;
    if (changeSats < 546) throw new Error('This payment leaves too little for a fresh change vault after the fee.');
    const signingLock = plan.locks[0];
    let created = reusableChangeLock;
    if (!created || created.networkId !== details.networkId || created.level !== signingLock.level) {
      created = await send({
        type: 'pqsb:create-lock', level: signingLock.level, networkId: details.networkId,
        label: `Change vault · Level ${signingLock.level}`,
      });
      reusableChangeLock = created;
    }
    const locktime = 500_000_000 + randomIntegerBelow(536_870_912);
    const inputs = plan.locks.map((lock) => ({ lock, funding: lock.confirmedUtxos[0] }));
    const built = await send({
      type: 'pqsb:build-spend',
      request: {
        fundingOutputs: inputs.map(({ funding }) => ({ txid: funding.txid, vout: funding.vout, amountSats: funding.value })),
        locktime, recipientSats: details.amountSats, feeSats: plan.fee,
        destination: details.address, changeDestination: created.address, networkId: details.networkId,
      },
    });
    spend = {
      locks: plan.locks,
      inputs: inputs.map(({ lock, funding }) => ({ lock, funding, cursor: 1 + randomIntegerBelow(0x7fff_fffe), signed: false })),
      recipientSats: details.amountSats,
      destination: details.address,
      feeSats: plan.fee,
      inputTotalSats: plan.total,
      changeSats: built.changeSats,
      changeLockId: created.id,
      changeDestination: created.address,
      txHex: built.txHex,
      txid: null,
      locktime,
      tries: 0,
    };
    byId('network-fee').textContent = `${plan.fee.toLocaleString()} sats${btcUsdPrice && details.networkId === 'mainnet' ? ` ≈ $${(plan.fee / 100_000_000 * btcUsdPrice).toFixed(2)}` : ''}`;
    byId('vault-count').textContent = `${plan.locks.length} ${plan.locks.length === 1 ? 'vault' : 'vaults'}`;
    byId('vault-count-row').hidden = false;
    byId('change-address').textContent = compactAddress(created.address);
    byId('change-address').title = created.address;
    byId('change-address-row').hidden = false;
    byId('approve-button').textContent = 'Approve & sign';
    updateApproveEnabled(true);
  } catch (error) {
    spend = null;
    byId('network-fee').textContent = 'Unavailable';
    showReviewError(error instanceof Error ? error.message : 'Could not prepare this payment.', true);
  } finally {
    endWalletActivity();
  }
}

function showSearching(activeSpend) {
  byId('heading-block').hidden = true;
  byId('amount-block').hidden = true;
  byId('details-card').hidden = true;
  byId('warning').hidden = true;
  byId('error-panel').hidden = true;
  byId('success-panel').hidden = true;
  byId('progress-panel').hidden = false;
  byId('progress-title').textContent = 'Signing your payment';
  byId('progress-message').textContent = `${siteHost} asks you to sign a payment.`;
  byId('progress-amount').textContent = `${activeSpend.recipientSats.toLocaleString()} sats`;
  byId('progress-recipient').textContent = compactAddress(activeSpend.destination);
  byId('progress-recipient').title = activeSpend.destination;
  byId('progress-fee').textContent = `${activeSpend.feeSats.toLocaleString()} sats`;
  byId('progress-count').textContent = '0';
  byId('progress-elapsed').textContent = '00:00';
  stopProgressTimer();
  cancelRequested = false;
  signingStartedAt = Date.now();
  signingTimer = setInterval(() => {
    const elapsedSeconds = Math.floor((Date.now() - signingStartedAt) / 1000);
    const minutes = Math.floor(elapsedSeconds / 60).toString().padStart(2, '0');
    const seconds = (elapsedSeconds % 60).toString().padStart(2, '0');
    byId('progress-elapsed').textContent = `${minutes}:${seconds}`;
  }, 1_000);
  byId('reject-button').hidden = true;
  byId('approve-button').hidden = true;
  byId('cancel-search-button').hidden = false;
  byId('cancel-search-button').disabled = false;
  byId('cancel-search-button').textContent = 'Cancel';
  byId('close-button').hidden = true;
}

async function signAndReturn() {
  if (!spend) return;
  beginWalletActivity();
  const activeSpend = spend;
  updateApproveEnabled(false);
  showSearching(activeSpend);
  try {
    for (let index = 0; index < activeSpend.inputs.length; index += 1) {
      const input = activeSpend.inputs[index];
      if (input.signed) continue;
      while (activeSpend.tries < 100_000_000) {
        if (cancelRequested) return;
        const signed = await send({
          type: 'pqsb:sign-spend', lockId: input.lock.id,
          inputs: activeSpend.inputs.map(({ lock, funding }) => ({ lockId: lock.id, txid: funding.txid, vout: funding.vout, amountSats: funding.value })),
          inputIndex: index, amountSats: input.funding.value, recipientSats: activeSpend.recipientSats,
          feeSats: activeSpend.feeSats, destination: activeSpend.destination,
          changeLockId: activeSpend.changeLockId, changeDestination: activeSpend.changeDestination,
          txHex: activeSpend.txHex, startSequence: input.cursor, startLocktime: activeSpend.locktime,
          maxTries: 500_000, maxFeeSats: 20_000,
        });
        if (cancelRequested) return;
        activeSpend.tries += Number(signed.tries || 0);
        byId('progress-count').textContent = activeSpend.tries.toLocaleString();
        input.cursor = signed.nextSequence;
        if (signed.complete) {
          input.signed = true;
          activeSpend.txHex = signed.signedTx;
          activeSpend.txid = signed.txid;
          break;
        }
        if (input.cursor > 0x7fff_ffff) throw new Error('The signing search range was exhausted. Please reject this request and ask the site to retry.');
      }
      if (activeSpend.tries >= 100_000_000 && !input.signed) throw new Error('The signing search reached its limit. You can try the payment again.');
    }
    if (cancelRequested) return;
    activeSpend.signatureReady = true;
    await recordSignedPayment(activeSpend);
  } catch (error) {
    if (cancelRequested) return;
    stopProgressTimer();
    byId('progress-panel').hidden = true;
    showReviewError(error instanceof Error ? error.message : 'Could not sign this payment.', true);
    if (activeSpend.signatureReady) byId('retry-button').textContent = 'Save and return signed transaction';
  } finally {
    endWalletActivity();
  }
}

async function recordSignedPayment(activeSpend) {
  if (activeSpend.recordingCommitment || activeSpend.commitmentSaved) return;
  activeSpend.recordingCommitment = true;
  try {
    await send({
      type: 'pqsb:mark-spend-signed',
      lockIds: activeSpend.locks.map((lock) => lock.id),
      txid: activeSpend.txid,
      signedTransactionHex: activeSpend.txHex,
      requestId,
      networkId: details.networkId,
      destination: details.address,
      amountSats: details.amountSats,
      feeSats: activeSpend.feeSats,
    });
    activeSpend.commitmentSaved = true;
    activeSpend.deliveryReady = true;
    byId('reject-button').hidden = true;
    byId('cancel-search-button').hidden = true;
  } finally {
    activeSpend.recordingCommitment = false;
  }
  await returnSignedPayment(activeSpend);
}

async function returnSignedPayment(activeSpend) {
  if (activeSpend.returningTransaction) return;
  activeSpend.returningTransaction = true;
  stopProgressTimer();
  byId('progress-title').textContent = 'Returning signed transaction';
  byId('progress-message').textContent = `Sharing the signed transaction with ${siteHost}.`;
  byId('cancel-search-button').hidden = true;
  byId('error-panel').hidden = true;
  byId('reject-button').hidden = true;
  byId('approve-button').hidden = true;
  byId('close-button').hidden = true;
  try {
    const result = await send({
      type: 'pqsb:dapp-payment-complete', requestId,
      txid: activeSpend.txid,
      signedTransactionHex: activeSpend.txHex,
    });
    byId('progress-panel').hidden = true;
    byId('success-panel').hidden = false;
    byId('success-title').textContent = result.delivered ? 'Payment signed' : 'Signed payment saved';
    byId('success-message').textContent = result.delivered
      ? `The signed transaction was returned to ${siteHost}. The site can now submit it to the network.`
      : `The signed transaction is saved. Return to ${siteHost} and retry the same payment request to receive it.`;
    byId('success-txid').textContent = activeSpend.txid;
    byId('reject-button').hidden = true;
    byId('approve-button').hidden = true;
    byId('cancel-search-button').hidden = true;
    byId('close-button').hidden = false;
    byId('close-button').focus();
  } catch (error) {
    byId('progress-panel').hidden = true;
    showReviewError(error instanceof Error ? error.message : 'Could not return the signed transaction. Try again.', true);
    byId('retry-button').textContent = 'Return signed transaction';
    activeSpend.deliveryReady = true;
    byId('reject-button').hidden = true;
  } finally {
    activeSpend.returningTransaction = false;
  }
}

async function rejectPayment(button = byId('reject-button')) {
  if (spend?.commitmentSaved || spend?.deliveryReady) return;
  button.disabled = true;
  try { await send({ type: 'pqsb:dapp-payment-reject', requestId }); }
  catch (error) {
    cancelRequested = false;
    if (byId('payment-app').classList.contains('wallet-locked')) {
      byId('unlock-error').textContent = error instanceof Error ? error.message : 'Could not reject this payment. Try again.';
      byId('unlock-error').hidden = false;
    } else {
      showReviewError(error instanceof Error ? error.message : 'Could not reject this payment. Try again.', false);
    }
    button.disabled = false;
    return;
  }
  window.close();
}

async function cancelSigning() {
  cancelRequested = true;
  stopProgressTimer();
  byId('cancel-search-button').disabled = true;
  byId('cancel-search-button').textContent = 'Cancelling…';
  try {
    await send({ type: 'pqsb:dapp-payment-reject', requestId });
    window.close();
  } catch (error) {
    cancelRequested = false;
    showReviewError(error instanceof Error ? error.message : 'Could not cancel this payment. Try again.', false);
    byId('reject-button').disabled = false;
  }
}

async function unlockAndPrepare() {
  const button = byId('unlock-button');
  button.disabled = true;
  byId('unlock-error').hidden = true;
  let walletUnlocked = false;
  try {
    const passphrase = byId('unlock-password').value;
    if (!passphrase) throw new Error('Enter your password.');
    await send({ type: 'pqsb:unlock-wallet', passphrase });
    walletUnlocked = true;
    byId('unlock-panel').hidden = true;
    byId('heading-block').hidden = false;
    byId('amount-block').hidden = false;
    byId('details-card').hidden = false;
    byId('warning').hidden = !firstPaymentToRecipient;
    byId('payment-actions').hidden = false;
    byId('payment-app').classList.remove('wallet-locked');
    byId('payment-content').classList.remove('wallet-locked');
    // Re-fetch the request after unlocking so a saved signed transaction can
    // be returned unchanged if this approval page was reopened for delivery.
    await initialize();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not unlock the wallet.';
    if (walletUnlocked) {
      showReviewError(message, false);
    } else {
      byId('unlock-error').textContent = message;
      byId('unlock-error').hidden = false;
      byId('unlock-password').focus();
    }
  } finally { button.disabled = false; }
}

async function initialize() {
  if (!/^[0-9a-f-]{36}$/i.test(requestId || '')) throw new Error('This payment request is invalid or expired.');
  details = await send({ type: 'pqsb:dapp-payment-details', requestId });
  const site = new URL(details.origin);
  siteHost = site.host;
  byId('site-name').textContent = site.hostname.replace(/^www\./i, '');
  byId('site-origin').textContent = details.origin;
  byId('site-mark').textContent = site.hostname.replace(/^www\./i, '').charAt(0).toUpperCase() || '?';
  byId('request-description').textContent = `${siteHost} asks you to sign a payment.`;
  byId('amount-sats').textContent = details.amountSats.toLocaleString();
  byId('amount-coin').textContent = `≈ ${coinAmount(details.amountSats, details.networkId)}`;
  const addressParts = details.address.match(/.{1,4}/g) || [details.address];
  byId('recipient').replaceChildren(...addressParts.map((part, index) => {
    const chunk = document.createElement('span');
    chunk.textContent = part;
    if (index < 2 || index >= addressParts.length - 2) chunk.className = 'address-edge';
    return chunk;
  }));
  setNetwork(details.networkId);
  const historyStore = await chrome.storage.local.get('pq-wallet-transaction-history-v1');
  const history = historyStore['pq-wallet-transaction-history-v1'];
  const recent = Array.isArray(history?.[details.networkId]) ? history[details.networkId] : [];
  firstPaymentToRecipient = !recent.some((tx) => tx?.direction === 'sent'
    && typeof tx.destination === 'string' && tx.destination.toLowerCase() === details.address.toLowerCase());
  byId('warning').hidden = !firstPaymentToRecipient;
  await loadFiatPrice();
  const state = await send({ type: 'pqsb:wallet-state' });
  if (!state.initialized) throw new Error('Finish setting up Poqum before approving this payment.');
  if (!state.unlocked) {
    byId('payment-app').classList.add('wallet-locked');
    byId('payment-content').classList.add('wallet-locked');
    byId('payment-actions').hidden = true;
    byId('heading-block').hidden = true;
    byId('unlock-panel').hidden = false;
    byId('amount-block').hidden = true;
    byId('details-card').hidden = true;
    byId('warning').hidden = true;
    byId('approve-button').hidden = true;
    byId('unlock-password').focus();
    return;
  }
  byId('payment-app').classList.remove('wallet-locked');
  byId('payment-content').classList.remove('wallet-locked');
  byId('payment-actions').hidden = false;
  byId('heading-block').hidden = false;
  byId('unlock-panel').hidden = true;
  byId('approve-button').hidden = false;
  if (details.signedTransactionHex && details.signedTxid && Array.isArray(details.commitmentLockIds)) {
    spend = {
      txid: details.signedTxid,
      txHex: details.signedTransactionHex,
      locks: details.commitmentLockIds.map((id) => ({ id })),
      deliveryReady: true,
      commitmentSaved: true,
    };
    showReviewError('This signed payment is ready to return to the requesting site.', true);
    byId('retry-button').textContent = 'Return signed transaction';
    byId('reject-button').hidden = true;
    return;
  }
  byId('review-disclosure').hidden = false;
  byId('network-fee').textContent = 'Not checked';
  byId('approve-button').textContent = 'Review payment';
  updateApproveEnabled(true);
}

byId('approve-button').addEventListener('click', () => {
  if (spend?.deliveryReady) void returnSignedPayment(spend);
  else if (spend) void signAndReturn();
  else void prepareReview();
});
byId('reject-button').addEventListener('click', () => { void rejectPayment(); });
byId('cancel-search-button').addEventListener('click', () => { void cancelSigning(); });
byId('retry-button').addEventListener('click', () => {
  if (spend?.deliveryReady) void returnSignedPayment(spend);
  else if (spend?.signatureReady) void recordSignedPayment(spend).catch((error) => {
    showReviewError(error instanceof Error ? error.message : 'Could not save the signed payment.', true);
    byId('retry-button').textContent = 'Save and return signed transaction';
  });
  else void prepareReview();
});
byId('retry-fee').addEventListener('click', () => { void prepareReview(); });
byId('unlock-button').addEventListener('click', () => { void unlockAndPrepare(); });
byId('reject-locked-button').addEventListener('click', (event) => { void rejectPayment(event.currentTarget); });
byId('unlock-password').addEventListener('keydown', (event) => { if (event.key === 'Enter') void unlockAndPrepare(); });
byId('unlock-password').addEventListener('input', () => { byId('unlock-error').hidden = true; });
byId('unlock-password-visibility').addEventListener('click', () => {
  const input = byId('unlock-password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  byId('unlock-password-visibility').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  input.focus();
});
byId('close-button').addEventListener('click', () => window.close());

initialize().catch((error) => {
  showReviewError(error instanceof Error ? error.message : 'Could not load this payment request.', false);
  byId('approve-button').hidden = true;
});
