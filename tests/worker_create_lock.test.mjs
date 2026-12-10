import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const wasmPath = new URL('../engine/target/wasm32-unknown-unknown/release/pqsb_core.wasm', import.meta.url);
const testMnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

test('service worker creates a PQSB receive address and keeps lock secrets in extension storage', async () => {
  const wasmBytes = await readFile(wasmPath);
  const originalFetch = globalThis.fetch;
  const originalChrome = globalThis.chrome;
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const stored = {};
  const session = {};
  let onMessage;
  let installedCrypto = false;
  if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: (await import('node:crypto')).webcrypto,
      writable: true,
    });
    installedCrypto = true;
  }
  globalThis.chrome = {
    runtime: {
      id: 'test-extension',
      getURL: (name) => `chrome-extension://test/${name}`,
      onMessage: { addListener: (listener) => { onMessage = listener; } },
    },
    storage: {
      session: {
        get: async (key) => ({ [key]: session[key] }),
        set: async (values) => Object.assign(session, values),
        remove: async (key) => { delete session[key]; },
        setAccessLevel: async () => {},
      },
      local: {
        get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, stored[key]])),
        set: async (values) => Object.assign(stored, values),
        remove: async (key) => { delete stored[key]; },
      },
    },
  };
  globalThis.fetch = async () => new Response(wasmBytes, { status: 200 });
  try {
    await import('../src/worker.js?create-lock-test');
    const setup = await new Promise((resolve) => {
      onMessage(
        { type: 'pqsb:create-wallet-password', passphrase: 'Test Wallet Passphrase 42!', mnemonic: testMnemonic },
        { id: 'test-extension' },
        resolve,
      );
    });
    assert.equal(setup.ok, true, setup.error);
    const response = await new Promise((resolve) => {
      const keepAlive = onMessage(
        { type: 'pqsb:create-lock', level: 72, networkId: 'testnet4', label: 'Test receive lock', userId: 'user-test' },
        { id: 'test-extension' },
        resolve,
      );
      assert.equal(keepAlive, true);
    });
    assert.equal(response.ok, true, response.error);
    assert.match(response.address, /^tb1q/);
    assert.equal(response.level, 72);
    assert.equal(response.networkId, 'testnet4');
    assert.equal(response.label, 'Test receive lock');
    assert.equal('lock' in response, false, 'private lock JSON must not be sent back to the UI');
    assert.equal(stored['pq-wallet-pqsb-locks-v1'], undefined, 'legacy plaintext storage must be removed');
    assert.ok(stored['pq-wallet-encrypted-wallet-v1']?.ciphertext, 'vault records must be encrypted at rest');
    const unlocked = await new Promise((resolve) => {
      onMessage({ type: 'pqsb:get-locks' }, { id: 'test-extension' }, resolve);
    });
    assert.equal(unlocked.ok, true, unlocked.error);
    const storedLock = unlocked.locks[response.id];
    assert.equal(storedLock.address, response.address);
    assert.equal(storedLock.lock.lock, 'p2wsh-pins');
    assert.equal(storedLock.lock.scalars.length, 79);
    assert.equal(storedLock.lock.spent_by, null);
  } finally {
    globalThis.fetch = originalFetch;
    if (installedCrypto) {
      if (originalCryptoDescriptor) Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
      else delete globalThis.crypto;
    }
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  }
});
