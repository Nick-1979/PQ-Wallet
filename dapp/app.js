const $ = (id) => document.getElementById(id);
let provider = null;
let connectedAddress = '';
const paymentRetryKeys = new Map();

function safeRetryKeyGet(key) {
  try {
    const stored = sessionStorage.getItem(key);
    if (stored) paymentRetryKeys.set(key, stored);
    return stored || paymentRetryKeys.get(key) || null;
  } catch {
    return paymentRetryKeys.get(key) || null;
  }
}

function safeRetryKeySet(key, value) {
  paymentRetryKeys.set(key, value);
  try { sessionStorage.setItem(key, value); } catch { /* The in-memory key still supports retries in this page. */ }
}

function safeRetryKeyRemove(key) {
  paymentRetryKeys.delete(key);
  try { sessionStorage.removeItem(key); } catch { /* A successful wallet result must not become a reported failure. */ }
}

function canonicalRecipientForRetry(address) {
  return address === address.toUpperCase() || address === address.toLowerCase()
    ? address.toLowerCase()
    : address;
}

function discoverProvider() {
  if (window.poqum && typeof window.poqum === 'object') return { api: window.poqum, name: 'Poqum' };
  if (window.unisat && typeof window.unisat === 'object') return { api: window.unisat, name: 'UniSat-compatible' };
  return null;
}

function renderProvider() {
  provider = discoverProvider();
  const dot = $('provider-dot');
  const label = $('provider-label');
  const detail = $('provider-detail');
  dot.className = `status-dot ${provider ? 'online' : 'offline'}`;
  label.textContent = provider ? `${provider.name} provider detected` : 'No compatible wallet provider found';
  detail.textContent = provider
    ? 'Ready to send a connection request. The wallet will ask you to approve access.'
    : 'Reload the unpacked extension at chrome://extensions, open Poqum from this tab’s toolbar, then select Refresh here.';
  $('connect').disabled = !provider;
  $('sign-message').disabled = !connectedAddress;
  $('send').disabled = !provider || !connectedAddress;
  $('try-blind-signing').disabled = !provider;
}

function log(message, data) {
  $('result-message').textContent = message;
  const output = $('result-data');
  output.hidden = data === undefined;
  output.textContent = data === undefined ? '' : JSON.stringify(data, (_, value) => typeof value === 'bigint' ? value.toString() : value, 2);
}

function renderConnection(accounts = []) {
  connectedAddress = Array.isArray(accounts) ? (accounts[0] || '') : '';
  $('account-address').textContent = connectedAddress;
  $('account-row').hidden = !connectedAddress;
}

async function connect() {
  renderProvider();
  if (!provider) return log('No provider is available.');
  try {
    let accounts;
    if (typeof provider.api.requestAccounts === 'function') {
      accounts = await provider.api.requestAccounts();
    } else if (typeof provider.api.request === 'function') {
      const response = await provider.api.request('getAccounts', { purposes: ['payment'], message: 'Connect to the Poqum connection lab.' });
      if (response?.status === 'error') throw new Error(response.error?.message || 'Connection was rejected.');
      accounts = response?.result?.addresses?.map((item) => item.address) || response?.addresses?.map((item) => item.address) || [];
    } else {
      throw new Error('This provider does not expose a supported account connection method.');
    }
    const address = Array.isArray(accounts) ? accounts[0] : accounts;
    if (!address) throw new Error('The wallet returned no receiving address.');
    renderConnection([address]);
    renderProvider();
    log('Wallet connected. Address access was approved.', { provider: provider.name, address });
  } catch (error) {
    log(error instanceof Error ? error.message : 'Connection request failed.');
  }
}

async function signMessage() {
  renderProvider();
  if (!provider || !connectedAddress) return;
  const message = $('message').value;
  try {
    let result;
    if (typeof provider.api.signMessage === 'function') result = await provider.api.signMessage(message, 'ecdsa');
    else if (typeof provider.api.request === 'function') {
      result = await provider.api.request('signMessage', { address: connectedAddress, message });
      if (result?.status === 'error') throw new Error(result.error?.message || 'Signature was rejected.');
    } else throw new Error('Message signing is not supported by this provider.');
    log('Message signature returned.', result);
  } catch (error) {
    log(error instanceof Error ? error.message : 'Message signing failed.');
  }
}

async function sendPayment() {
  renderProvider();
  if (!provider || !connectedAddress) return;
  const submittedRecipient = $('recipient').value.trim();
  const recipient = canonicalRecipientForRetry(submittedRecipient);
  const amount = Number($('amount').value);
  if (!recipient || !Number.isSafeInteger(amount) || amount < 1) return log('Enter a recipient and a positive whole number of sats.');
  try {
    const retryKeyStorage = `poqum-payment-retry:${recipient}:${amount}`;
    let idempotencyKey = safeRetryKeyGet(retryKeyStorage);
    if (!idempotencyKey) {
      idempotencyKey = crypto.randomUUID();
      safeRetryKeySet(retryKeyStorage, idempotencyKey);
    }
    let result;
    if (typeof provider.api.sendBitcoin === 'function') result = await provider.api.sendBitcoin(submittedRecipient, amount, { idempotencyKey });
    else if (typeof provider.api.request === 'function') {
      result = await provider.api.request('sendTransfer', { recipients: [{ address: submittedRecipient, amountSats: BigInt(amount) }], senderAddress: connectedAddress, network: { type: 'Testnet' }, idempotencyKey });
      if (result?.status === 'error') throw new Error(result.error?.message || 'Payment was rejected.');
    } else throw new Error('Payments are not supported by this provider.');
    if (safeRetryKeyGet(retryKeyStorage) === idempotencyKey) safeRetryKeyRemove(retryKeyStorage);
    log(result?.signedTransactionHex
      ? 'Signed transaction returned to the dApp. It can now broadcast it.'
      : 'Wallet returned a payment result.', result);
  } catch (error) {
    log(error instanceof Error ? error.message : 'Payment request failed.');
  }
}

async function tryBlindSigning() {
  renderProvider();
  if (!provider) return log('No wallet provider is available.');
  const rawData = '0x9f3a21c97b84e0d1c5a6f2b97e3d40a18c6b5f7249d0e3a1b86c4f5d2e07a9b1';
  const status = $('blind-signing-status');
  const label = $('blind-blocked-copy');
  try {
    await provider.api.request('signPsbt', { psbtHex: rawData });
    status.textContent = 'This wallet unexpectedly accepted unreadable signing data.';
    label.textContent = 'Unexpected response · review wallet behavior';
    log('The wallet returned from the blind-signing request.', { method: 'signPsbt' });
  } catch (error) {
    status.textContent = 'Poqum blocked the request here. No signing popup opened and nothing was signed.';
    label.textContent = 'Unreadable request · blocked';
    log(error instanceof Error ? error.message : 'Blind signing was blocked.', {
      method: 'signPsbt',
      payload: rawData,
      result: 'Rejected in the dApp provider; no wallet approval was requested.',
    });
  }
  status.hidden = false;
}

$('connect').addEventListener('click', connect);
$('sign-message').addEventListener('click', signMessage);
$('send').addEventListener('click', sendPayment);
$('try-blind-signing').addEventListener('click', tryBlindSigning);
$('refresh-provider').addEventListener('click', renderProvider);
$('clear-log').addEventListener('click', () => log('No wallet request made yet.'));
$('disconnect').addEventListener('click', async () => {
  if (typeof provider?.api?.disconnect !== 'function') {
    return log('This wallet provider does not support disconnecting from the page.');
  }
  try {
    await provider.api.disconnect();
    renderConnection([]);
    renderProvider();
    log('Disconnected from Poqum. Connect again to request access.');
  } catch (error) {
    log(error instanceof Error ? error.message : 'Could not disconnect from Poqum.');
  }
});

window.addEventListener('poqum#initialized', renderProvider);
window.addEventListener('unisat#initialized', renderProvider);
window.addEventListener('load', () => {
  const activeProvider = discoverProvider()?.api;
  if (typeof activeProvider?.on === 'function') {
    activeProvider.on('accountsChanged', (accounts) => {
      renderConnection(accounts);
      renderProvider();
    });
    activeProvider.getAccounts?.().then((accounts) => {
      renderConnection(accounts);
      renderProvider();
    }).catch(() => {});
  }
});

renderProvider();
