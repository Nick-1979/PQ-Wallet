const byId = (id) => document.getElementById(id);
const requestId = new URLSearchParams(location.search).get('request');
const requestType = new URLSearchParams(location.search).get('type') === 'message' ? 'message' : 'connect';
let selectedLockId = '';

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error || 'The wallet request failed.');
  return response;
}

function showError(message) {
  const error = byId('error');
  error.textContent = message;
  error.hidden = false;
}

async function loadRequest() {
  if (!/^[0-9a-f-]{36}$/i.test(requestId || '')) throw new Error('This connection request is invalid or expired.');
  const isMessage = requestType === 'message';
  const details = await send({ type: isMessage ? 'pqsb:dapp-sign-message-details' : 'pqsb:dapp-connect-details', requestId });
  const origin = new URL(details.origin);
  const siteName = origin.hostname.replace(/^www\./i, '');
  byId('site-name').textContent = siteName;
  byId('site-url').textContent = details.origin;
  byId('site-intro').textContent = isMessage
    ? `${siteName} asks you to sign a message to prove it’s you.`
    : `${siteName} wants to connect to your wallet.`;
  byId('site-mark').textContent = siteName.charAt(0).toUpperCase() || '?';
  const network = byId('network');
  network.classList.toggle('testnet', details.networkId !== 'mainnet');
  network.querySelector('span').textContent = details.networkId === 'mainnet' ? 'Mainnet' : 'Testnet 4';
  document.title = `${isMessage ? 'Sign message for' : 'Connect'} ${siteName} · Poqum`;
  const state = await send({ type: 'pqsb:wallet-state' });
  byId('unlock-panel').hidden = Boolean(state.unlocked);
  byId('unlock-error').hidden = true;
  if (!state.unlocked) {
    byId('site-intro').textContent = 'Unlock your wallet to review this request. You can reject it at any time.';
    byId('permissions').hidden = true;
    byId('connection-safety-note').hidden = true;
    byId('message-request').hidden = true;
    byId('empty-state').hidden = true;
    byId('approve').disabled = true;
    byId('unlock-password').focus();
    return;
  }
  byId('permissions').hidden = false;
  byId('connection-safety-note').hidden = false;
  if (isMessage) {
    byId('request-kind').textContent = 'Sign message';
    byId('request-kind').classList.add('message-request-kind');
    byId('page-title').textContent = 'Sign in with your wallet';
    byId('permissions').hidden = true;
    byId('connection-safety-note').hidden = true;
    byId('message-text').textContent = details.message;
    byId('message-request').hidden = false;
    byId('approve').disabled = false;
    byId('approve').textContent = 'Sign message';
    return;
  }
  selectedLockId = details.accounts[0]?.id || '';
  byId('empty-state').hidden = Boolean(selectedLockId);
  byId('approve').disabled = !selectedLockId;
}

async function unlockAndReloadRequest() {
  const button = byId('unlock-button');
  const password = byId('unlock-password');
  const error = byId('unlock-error');
  button.disabled = true;
  error.hidden = true;
  try {
    if (!password.value) throw new Error('Enter your wallet password.');
    await send({ type: 'pqsb:unlock-wallet', passphrase: password.value });
    password.value = '';
    await loadRequest();
  } catch (reason) {
    error.textContent = reason instanceof Error ? reason.message : 'Could not unlock your wallet.';
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
}

byId('unlock-button').addEventListener('click', () => { void unlockAndReloadRequest(); });
byId('unlock-password').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') void unlockAndReloadRequest();
});

byId('approve').addEventListener('click', async () => {
  byId('approve').disabled = true;
  byId('approve').textContent = 'Connecting…';
  try {
    const type = requestType === 'message' ? 'pqsb:dapp-sign-message-approve' : 'pqsb:dapp-connect-approve';
    await send({ type, requestId, lockId: selectedLockId });
    window.close();
  } catch (error) {
    byId('approve').disabled = requestType !== 'message' && !selectedLockId;
    byId('approve').textContent = requestType === 'message' ? 'Sign message' : 'Connect';
    showError(error instanceof Error ? error.message : 'Could not connect this site.');
  }
});

byId('reject').addEventListener('click', async () => {
  byId('reject').disabled = true;
  const type = requestType === 'message' ? 'pqsb:dapp-sign-message-reject' : 'pqsb:dapp-connect-reject';
  try { await send({ type, requestId }); } catch { /* Request may already have expired. */ }
  window.close();
});

loadRequest().catch((error) => {
  showError(error instanceof Error ? error.message : 'Could not load this connection request.');
  byId('approve').disabled = true;
});
