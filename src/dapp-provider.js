(() => {
  if (window.poqum?.isPoqum) return;
  const canExposePoqum = !('poqum' in window);
  const canExposeUniSatAlias = !('unisat' in window);
  if (!canExposePoqum && !canExposeUniSatAlias) return;

  const pending = new Map();
  const automaticRetryKeys = new Map();
  const revokedConnectionIds = new Set();
  const listeners = new Map();
  let connectedAccounts = [];
  let connectedNetwork = null;
  let connectedConnectionId = null;
  let connectionStateReady = false;
  let initialConnectionSnapshotInvalidated = false;
  let connectionHandshakeTimer = null;
  const initialAccountRequests = [];

  function finishConnectionHandshake(error = null) {
    if (connectionStateReady) return;
    connectionStateReady = true;
    clearTimeout(connectionHandshakeTimer);
    for (const waiter of initialAccountRequests.splice(0)) {
      if (error) waiter.reject(error);
      else request('requestAccounts', waiter.params).then(waiter.resolve, waiter.reject);
    }
  }

  function clearConnection() {
    const hadPendingRequests = pending.size > 0;
    const wasConnected = connectedAccounts.length > 0 || connectedNetwork !== null;
    connectedAccounts = [];
    connectedNetwork = null;
    connectedConnectionId = null;
    initialConnectionSnapshotInvalidated = true;
    finishConnectionHandshake(new Error('The connection request was cancelled.'));
    for (const [id, requestState] of pending) {
      pending.delete(id);
      requestState.reject(new Error('The connection request was cancelled.'));
    }
    if (wasConnected) {
      emit('accountsChanged', []);
      emit('disconnect', { code: 4900, message: 'Disconnected from Poqum.' });
    }
    return Promise.resolve({ disconnected: wasConnected || hadPendingRequests });
  }

  function disconnect() {
    window.postMessage({ target: 'poqum:extension', type: 'disconnect' }, window.location.origin);
    return clearConnection();
  }

  function emit(event, value) {
    for (const listener of listeners.get(event) || []) {
      try { listener(value); } catch (error) { console.error('[Poqum] Provider listener failed.', error); }
    }
  }

  function paymentRetryStorageKey(params) {
    return `poqum.payment-retry:${String(params.address || '').toLowerCase()}:${params.amountSats}`;
  }

  function request(method, params = {}) {
    if (method && typeof method === 'object') {
      params = method.params || {};
      method = method.method;
    }
    if (method === 'getAccounts') {
      return Promise.resolve([...connectedAccounts]);
    }
    if (method === 'requestAccounts' && !connectionStateReady) {
      return new Promise((resolve, reject) => initialAccountRequests.push({ resolve, reject, params }));
    }
    if (method === 'requestAccounts' && connectedAccounts.length) return Promise.resolve([...connectedAccounts]);
    if (method === 'getNetwork') {
      if (connectedNetwork) return Promise.resolve(connectedNetwork === 'mainnet' ? 'livenet' : 'testnet');
      return Promise.reject(new Error('Connect to Poqum before requesting the network.'));
    }
    if (method === 'disconnect') return disconnect();
    if (['signPsbt', 'signTransaction', 'signRawTransaction', 'signRawTransactionWithWallet'].includes(method)) {
      return Promise.reject(new Error('Poqum blocks blind signing. It will not sign unreadable transactions or raw data.'));
    }
    if (method === 'signMessage') {
      if (!connectedAccounts.length) return Promise.reject(new Error('Connect to Poqum before signing a message.'));
      const message = typeof params === 'string' ? params : params?.message;
      const type = typeof params === 'object' && params ? params.type : undefined;
      if (typeof message !== 'string' || !message.length) return Promise.reject(new Error('Enter a message to sign.'));
      if (type && type !== 'ecdsa') return Promise.reject(new Error('Poqum currently supports the ecdsa message-signature format.'));
    }
    if (method === 'sendBitcoin' || method === 'sendTransfer') {
      if (!connectedAccounts.length) return Promise.reject(new Error('Connect to Poqum before requesting a payment.'));
      let recipient;
      let amountSats;
      if (method === 'sendBitcoin') {
        recipient = params?.address;
        amountSats = params?.amountSats;
      } else {
        const recipients = params?.recipients;
        if (!Array.isArray(recipients) || recipients.length !== 1) {
          return Promise.reject(new Error('Poqum supports one recipient per payment request.'));
        }
        recipient = recipients[0]?.address;
        amountSats = recipients[0]?.amountSats;
        if (params?.senderAddress && params.senderAddress !== connectedAccounts[0]) {
          return Promise.reject(new Error('The payment sender does not match the connected Poqum address.'));
        }
        if (params?.network?.type && !['Testnet', 'Mainnet', 'Testnet4'].includes(params.network.type)) {
          return Promise.reject(new Error('Poqum only supports Bitcoin Mainnet and Testnet 4.'));
        }
        if (params?.network?.type === 'Mainnet' && connectedNetwork !== 'mainnet'
          || ['Testnet', 'Testnet4'].includes(params?.network?.type) && connectedNetwork !== 'testnet4') {
          return Promise.reject(new Error('The requested payment network does not match the connected Poqum network.'));
        }
      }
      if (typeof recipient !== 'string' || !recipient.trim()) return Promise.reject(new Error('Enter a recipient Bitcoin address.'));
      if (typeof amountSats === 'bigint') amountSats = amountSats.toString();
      if (typeof amountSats === 'number' && Number.isSafeInteger(amountSats)) amountSats = String(amountSats);
      if (typeof amountSats !== 'string' || !/^\d{1,15}$/.test(amountSats) || BigInt(amountSats) < 1n) {
        return Promise.reject(new Error('Payment amount must be a positive whole number of sats.'));
      }
      amountSats = BigInt(amountSats).toString();
      let idempotencyKey = params?.idempotencyKey;
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[\w.-]{1,128}$/.test(idempotencyKey))) {
        return Promise.reject(new Error('Payment idempotencyKey must be 1–128 letters, numbers, dots, underscores, or hyphens.'));
      }
      const suppliedIdempotencyKey = idempotencyKey !== undefined;
      let autoRetryStorageKey = null;
      if (!idempotencyKey) {
        const retryParams = { address: recipient.trim(), amountSats, networkId: connectedNetwork };
        const storageKey = paymentRetryStorageKey(retryParams);
        autoRetryStorageKey = storageKey;
        try {
          idempotencyKey = sessionStorage.getItem(storageKey);
          if (!idempotencyKey) idempotencyKey = automaticRetryKeys.get(storageKey);
          if (!idempotencyKey) {
            idempotencyKey = typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
                const random = Math.random() * 16 | 0;
                return (character === 'x' ? random : (random & 0x3 | 0x8)).toString(16);
              });
            sessionStorage.setItem(storageKey, idempotencyKey);
          }
        } catch {
          idempotencyKey = automaticRetryKeys.get(storageKey) || (typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
              const random = Math.random() * 16 | 0;
              return (character === 'x' ? random : (random & 0x3 | 0x8)).toString(16);
            }));
        }
        automaticRetryKeys.set(storageKey, idempotencyKey);
      }
      params = {
        address: recipient.trim(), amountSats, networkId: connectedNetwork,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(autoRetryStorageKey ? { autoRetryStorageKey, automaticIdempotencyKey: !suppliedIdempotencyKey } : {}),
      };
    }
    if (!['requestAccounts', 'signMessage', 'sendBitcoin', 'sendTransfer'].includes(method)) return Promise.reject(new Error(`Poqum does not support ${String(method)} yet.`));

    const id = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
        const random = Math.random() * 16 | 0;
        return (character === 'x' ? random : (random & 0x3 | 0x8)).toString(16);
      });
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method, params });
      window.postMessage({
        target: 'poqum:extension',
        type: 'request',
        id,
        method,
        params,
      }, window.location.origin);
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (message?.target === 'poqum:page' && message.type === 'connection-state') {
      if (initialConnectionSnapshotInvalidated) return;
      if (message.result?.connectionId && revokedConnectionIds.has(message.result.connectionId)) return;
      connectedAccounts = Array.isArray(message.result?.accounts) ? message.result.accounts : [];
      connectedNetwork = message.result?.networkId || null;
      connectedConnectionId = message.result?.connectionId || null;
      finishConnectionHandshake();
      emit('accountsChanged', [...connectedAccounts]);
      if (connectedNetwork) emit('networkChanged', connectedNetwork === 'mainnet' ? 'livenet' : 'testnet');
      return;
    }
    if (message?.target === 'poqum:page' && message.type === 'disconnect-from-wallet') {
      if (typeof message.connectionId === 'string') revokedConnectionIds.add(message.connectionId);
      if (!message.connectionId || message.connectionId === connectedConnectionId) clearConnection();
      return;
    }
    if (!message || message.target !== 'poqum:page' || message.type !== 'response' || typeof message.id !== 'string') return;
    const requestState = pending.get(message.id);
    if (!requestState) return;
    pending.delete(message.id);
    if (!message.result?.ok) {
      requestState.reject(new Error(message.result?.error || 'The wallet request failed.'));
      return;
    }
    if ((requestState.method === 'sendBitcoin' || requestState.method === 'sendTransfer')
      && requestState.params.automaticIdempotencyKey && requestState.params.idempotencyKey) {
      const { autoRetryStorageKey, idempotencyKey } = requestState.params;
      if (automaticRetryKeys.get(autoRetryStorageKey) === idempotencyKey) automaticRetryKeys.delete(autoRetryStorageKey);
      try {
        if (sessionStorage.getItem(autoRetryStorageKey) === idempotencyKey) sessionStorage.removeItem(autoRetryStorageKey);
      } catch { /* Best effort. */ }
    }
    if (requestState.method === 'signMessage') {
      requestState.resolve(message.result.signature);
      return;
    }
    if (requestState.method === 'sendBitcoin' || requestState.method === 'sendTransfer') {
      requestState.resolve({
        txid: message.result.txid,
        signedTransactionHex: message.result.signedTransactionHex,
      });
      return;
    }
    connectedAccounts = Array.isArray(message.result.accounts) ? message.result.accounts : [];
    connectedNetwork = message.result.networkId || null;
    connectedConnectionId = message.result.connectionId || null;
    emit('accountsChanged', [...connectedAccounts]);
    emit('networkChanged', connectedNetwork === 'mainnet' ? 'livenet' : 'testnet');
    requestState.resolve([...connectedAccounts]);
  });

  // MAIN-world injection can happen after the content-script handshake. Do not
  // leave requestAccounts pending forever in that case; it can open the regular
  // connection approval path once this bounded wait expires.
  connectionHandshakeTimer = setTimeout(() => finishConnectionHandshake(), 1_500);

  const provider = Object.freeze({
    isPoqum: true,
    name: 'Poqum Wallet',
    get isConnected() { return connectedAccounts.length > 0; },
    request,
    requestAccounts: () => request('requestAccounts'),
    signMessage: (message, type = 'ecdsa') => request('signMessage', { message, type }),
    sendBitcoin: (address, amountSats, options = {}) => request('sendBitcoin', {
      address, amountSats,
      ...(options && Object.prototype.hasOwnProperty.call(options, 'idempotencyKey')
        ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
    disconnect,
    getAccounts: () => Promise.resolve([...connectedAccounts]),
    getNetwork: () => request('getNetwork'),
    on(event, listener) {
      if (typeof listener !== 'function') return;
      const eventListeners = listeners.get(event) || new Set();
      eventListeners.add(listener);
      listeners.set(event, eventListeners);
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener);
    },
  });

  if (canExposePoqum) {
    Object.defineProperty(window, 'poqum', { value: provider, configurable: false, enumerable: false });
    window.dispatchEvent(new Event('poqum#initialized'));
  }

  // UniSat-compatible method names let dApps that only check for window.unisat
  // discover Poqum when UniSat is not installed. Never replace another wallet.
  if (canExposeUniSatAlias) {
    Object.defineProperty(window, 'unisat', { value: provider, configurable: true, writable: true, enumerable: false });
    window.dispatchEvent(new Event('unisat#initialized'));
  }
})();
