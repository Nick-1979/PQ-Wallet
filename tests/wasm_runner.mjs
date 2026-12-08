import { readFile } from 'node:fs/promises';

const wasmPath = process.argv[2];
if (!wasmPath) throw new Error('usage: node wasm_runner.mjs path/to/pqsb_core.wasm < requests.jsonl');
const bytes = await readFile(wasmPath);
const { instance } = await WebAssembly.instantiate(bytes, {});
const { memory, pqsb_alloc, pqsb_dealloc, pqsb_run, pqsb_free_result } = instance.exports;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
let input = '';
for await (const chunk of process.stdin) input += chunk;
for (const line of input.split(/\r?\n/).filter(Boolean)) {
  const data = encoder.encode(line);
  const ptr = pqsb_alloc(data.length);
  try {
    new Uint8Array(memory.buffer, ptr, data.length).set(data);
    const resultPtr = pqsb_run(ptr, data.length);
    try {
      const view = new Uint8Array(memory.buffer);
      let end = resultPtr;
      while (end < view.length && view[end] !== 0) end++;
      if (end === view.length) throw new Error('unterminated WASM response');
      console.log(decoder.decode(view.subarray(resultPtr, end)));
    } finally { pqsb_free_result(resultPtr); }
  } finally { pqsb_dealloc(ptr, data.length); }
}
