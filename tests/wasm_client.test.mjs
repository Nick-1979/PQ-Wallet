import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadPqsbWasm } from '../src/pqsb-wasm.js';

const wasmPath = new URL('../engine/target/wasm32-unknown-unknown/release/pqsb_core.wasm', import.meta.url);

test('extension client loads its packaged WASM and returns actionable input errors', async () => {
  const wasmBytes = await readFile(wasmPath);
  const originalFetch = globalThis.fetch;
  const originalChrome = globalThis.chrome;
  globalThis.chrome = { runtime: { getURL: (name) => `chrome-extension://test/${name}` } };
  globalThis.fetch = async () => new Response(wasmBytes, { status: 200 });
  try {
    const core = await loadPqsbWasm();
    assert.throws(() => core.run({ level: 42 }), /unsupported PQSB level/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  }
});
