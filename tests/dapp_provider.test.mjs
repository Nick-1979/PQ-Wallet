import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const providerSource = await readFile(new URL('../src/dapp-provider.js', import.meta.url), 'utf8');

function createProvider({ storageThrows = false } = {}) {
  const listeners = new Map();
  const sentMessages = [];
  const storedValues = new Map();
  let uuid = 0;
  const window = {
    location: { origin: 'https://dapp.example' },
    addEventListener(type, listener) {
      const callbacks = listeners.get(type) || [];
      callbacks.push(listener);
      listeners.set(type, callbacks);
    },
    dispatchEvent() {},
    postMessage(message) { sentMessages.push(message); },
  };
  const sessionStorage = {
    getItem(key) {
      if (storageThrows) throw new Error('Storage disabled');
      return storedValues.get(key) || null;
    },
    setItem(key, value) {
      if (storageThrows) throw new Error('Storage disabled');
      storedValues.set(key, value);
    },
    removeItem(key) {
      if (storageThrows) throw new Error('Storage disabled');
      storedValues.delete(key);
    },
  };
  vm.runInNewContext(providerSource, {
    window,
    sessionStorage,
    crypto: { randomUUID: () => `uuid-${++uuid}` },
    setTimeout: () => 1,
    clearTimeout() {},
    Event: class Event { constructor(type) { this.type = type; } },
    console,
    Math,
    Promise,
    Map,
    Set,
    Object,
    String,
    BigInt,
    Array,
    Number,
    RegExp,
    Error,
  });
  const emit = (data) => {
    for (const listener of listeners.get('message') || []) {
      listener({ source: window, origin: window.location.origin, data });
    }
  };
  const connect = () => emit({
    target: 'poqum:page',
    type: 'connection-state',
    result: { accounts: ['tb1qconnected'], networkId: 'testnet4', connectionId: 'connection-1' },
  });
  const response = (request, result) => emit({ target: 'poqum:page', type: 'response', id: request.id, result });
  return { window, sentMessages, connect, emit, response };
}

test('disconnect ignores a stale initial connection snapshot', async () => {
  const harness = createProvider();
  harness.connect();
  assert.equal((await harness.window.poqum.getAccounts())[0], 'tb1qconnected');

  await harness.window.poqum.disconnect();
  harness.connect();
  assert.equal((await harness.window.poqum.getAccounts()).length, 0);
});

test('sendBitcoin passes a malformed idempotency key to shared validation', async () => {
  const harness = createProvider();
  harness.connect();

  await assert.rejects(
    harness.window.poqum.sendBitcoin('tb1qrecipient', 1000, { idempotencyKey: 123 }),
    /Payment idempotencyKey must be/,
  );
  assert.equal(harness.sentMessages.filter((message) => message.type === 'request').length, 0);
});

test('automatic payment retry key survives errors and clears after success', async () => {
  const harness = createProvider();
  harness.connect();
  const send = () => harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);

  const firstPromise = send();
  const first = harness.sentMessages.at(-1);
  const firstKey = first.params.idempotencyKey;
  harness.response(first, { ok: false, error: 'Approval still pending.' });
  await assert.rejects(firstPromise, /Approval still pending/);

  const retryPromise = send();
  const retry = harness.sentMessages.at(-1);
  assert.equal(retry.params.idempotencyKey, firstKey);
  harness.response(retry, { ok: true, txid: 'a'.repeat(64), signedTransactionHex: '00'.repeat(100) });
  await retryPromise;

  const nextPromise = send();
  const next = harness.sentMessages.at(-1);
  assert.notEqual(next.params.idempotencyKey, firstKey);
  harness.response(next, { ok: false, error: 'Stop test request.' });
  await assert.rejects(nextPromise, /Stop test request/);
});

test('equivalent whole-satoshi amount strings reuse the automatic payment key', async () => {
  const harness = createProvider();
  harness.connect();

  const firstPromise = harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);
  const first = harness.sentMessages.at(-1);
  harness.response(first, { ok: false, error: 'Keep retry key.' });
  await assert.rejects(firstPromise, /Keep retry key/);

  const retryPromise = harness.window.poqum.sendBitcoin('tb1qrecipient', '01000');
  const retry = harness.sentMessages.at(-1);
  assert.equal(retry.params.amountSats, '1000');
  assert.equal(retry.params.idempotencyKey, first.params.idempotencyKey);
  harness.response(retry, { ok: false, error: 'Stop test request.' });
  await assert.rejects(retryPromise, /Stop test request/);
});

test('a late duplicate success does not erase the next payment retry key', async () => {
  const harness = createProvider();
  harness.connect();

  const firstPromise = harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);
  const first = harness.sentMessages.at(-1);
  const duplicatePromise = harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);
  const duplicate = harness.sentMessages.at(-1);
  assert.equal(duplicate.params.idempotencyKey, first.params.idempotencyKey);

  const success = { ok: true, txid: 'a'.repeat(64), signedTransactionHex: '00'.repeat(100) };
  harness.response(first, success);
  await firstPromise;

  const nextPromise = harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);
  const next = harness.sentMessages.at(-1);
  assert.notEqual(next.params.idempotencyKey, first.params.idempotencyKey);
  harness.response(duplicate, success);
  await duplicatePromise;

  const retryPromise = harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);
  const retry = harness.sentMessages.at(-1);
  assert.equal(retry.params.idempotencyKey, next.params.idempotencyKey);
  harness.response(next, { ok: false, error: 'Keep current key.' });
  harness.response(retry, { ok: false, error: 'Stop test request.' });
  await Promise.all([assert.rejects(nextPromise, /Keep current key/), assert.rejects(retryPromise, /Stop test request/)]);
});

test('disconnect received before the initial connection snapshot invalidates that snapshot', async () => {
  const harness = createProvider();
  harness.emit({ target: 'poqum:page', type: 'disconnect-from-wallet', connectionId: 'connection-1' });
  harness.connect();
  assert.equal((await harness.window.poqum.getAccounts()).length, 0);
});

test('payment requests still work when sessionStorage is unavailable', async () => {
  const harness = createProvider({ storageThrows: true });
  harness.connect();

  const firstPromise = harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);
  const first = harness.sentMessages.at(-1);
  assert.match(first.params.idempotencyKey, /^uuid-/);
  harness.response(first, { ok: false, error: 'Retry later.' });
  await assert.rejects(firstPromise, /Retry later/);

  const retryPromise = harness.window.poqum.sendBitcoin('tb1qrecipient', 1000);
  const retry = harness.sentMessages.at(-1);
  assert.equal(retry.params.idempotencyKey, first.params.idempotencyKey);
  harness.response(retry, { ok: false, error: 'Done.' });
  await assert.rejects(retryPromise, /Done/);
});
