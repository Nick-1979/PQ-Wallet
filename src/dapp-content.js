(() => {
  if (globalThis.__poqumDappBridgeInstalled) return;
  globalThis.__poqumDappBridgeInstalled = true;

  // Install the page-world API at document start so dApps can discover Poqum
  // without first opening the toolbar popup.
  const providerScript = document.createElement('script');
  providerScript.src = chrome.runtime.getURL('src/dapp-provider.js');
  providerScript.async = false;
  providerScript.addEventListener('load', () => {
    providerScript.remove();
    sendDappRequest({ type: 'pqsb:dapp-get-connection' })
      .then((result) => {
        window.postMessage({ target: 'poqum:page', type: 'connection-state', result }, window.location.origin);
      })
      .catch(() => {});
  }, { once: true });
  (document.documentElement || document).appendChild(providerScript);

  function sendDappRequest(message) {
    return new Promise((resolve, reject) => {
      let attempts = 0;
      const attempt = () => {
        if (!chrome.runtime?.id) {
          reject(new Error('Poqum was reloaded. Reopen the wallet and try again.'));
          return;
        }
        try {
          chrome.runtime.sendMessage(message).then(resolve).catch((error) => {
            attempts += 1;
            if (attempts >= 120) {
              reject(error);
              return;
            }
            setTimeout(attempt, 1_000);
          });
        } catch (error) {
          attempts += 1;
          if (attempts >= 120) reject(error);
          else setTimeout(attempt, 1_000);
        }
      };
      attempt();
    });
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== 'pq-wallet:dapp-disconnect-from-wallet' || message.origin !== window.location.origin
      || typeof message.connectionId !== 'string') return;
    window.postMessage({ target: 'poqum:page', type: 'disconnect-from-wallet', connectionId: message.connectionId }, window.location.origin);
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (!message || message.target !== 'poqum:extension') return;

    if (message.type === 'disconnect') {
      chrome.runtime.sendMessage({ type: 'pqsb:dapp-disconnect' }).catch(() => {});
      return;
    }
    if (message.type !== 'request' || typeof message.id !== 'string') return;
    if (message.method === 'signMessage') {
      sendDappRequest({
        type: 'pqsb:dapp-sign-message',
        requestId: message.id,
        message: typeof message.params === 'string' ? message.params : message.params?.message,
      })
        .then((result) => {
          window.postMessage({ target: 'poqum:page', type: 'response', id: message.id, result }, window.location.origin);
        })
        .catch((error) => {
          window.postMessage({ target: 'poqum:page', type: 'response', id: message.id, result: { ok: false, error: error?.message || 'Message signing failed.' } }, window.location.origin);
        });
      return;
    }
    if (message.method === 'sendBitcoin' || message.method === 'sendTransfer') {
      sendDappRequest({
        type: 'pqsb:dapp-payment',
        requestId: message.id,
        idempotencyKey: message.params?.idempotencyKey,
        address: message.params?.address,
        amountSats: message.params?.amountSats,
        networkId: message.params?.networkId,
      })
        .then((result) => {
          window.postMessage({ target: 'poqum:page', type: 'response', id: message.id, result }, window.location.origin);
        })
        .catch((error) => {
          window.postMessage({ target: 'poqum:page', type: 'response', id: message.id, result: { ok: false, error: error?.message || 'Payment request failed.' } }, window.location.origin);
        });
      return;
    }
    if (message.method !== 'requestAccounts') return;

    sendDappRequest({ type: 'pqsb:dapp-connect', requestId: message.id })
      .then((result) => {
        window.postMessage({ target: 'poqum:page', type: 'response', id: message.id, result }, window.location.origin);
      })
      .catch((error) => {
        window.postMessage({ target: 'poqum:page', type: 'response', id: message.id, result: { ok: false, error: error?.message || 'Wallet connection failed.' } }, window.location.origin);
      });
  });
})();
