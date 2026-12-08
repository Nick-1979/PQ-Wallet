/** Load the packaged WASM module from the extension itself (never a remote URL). */
export async function loadPqsbWasm(runtime = globalThis.chrome?.runtime) {
  if (!runtime?.getURL) throw new Error('PQSB WASM must be loaded by the installed Chrome extension.');
  const response = await fetch(runtime.getURL('wasm/pqsb_core.wasm'));
  if (!response.ok) throw new Error(`Could not load bundled PQSB WASM (${response.status}).`);
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
  const { memory, pqsb_alloc, pqsb_dealloc, pqsb_run, pqsb_free_result } = instance.exports;
  if (!(memory instanceof WebAssembly.Memory) || typeof pqsb_alloc !== 'function' || typeof pqsb_run !== 'function') {
    throw new Error('The bundled PQSB WASM has an incompatible interface.');
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return Object.freeze({
    run(request) {
      const input = encoder.encode(JSON.stringify(request));
      if (input.length > 64_000) throw new Error('PQSB request is too large.');
      const inputPtr = pqsb_alloc(input.length);
      if (!inputPtr) throw new Error('PQSB WASM could not allocate request memory.');
      try {
        new Uint8Array(memory.buffer, inputPtr, input.length).set(input);
        const outputPtr = pqsb_run(inputPtr, input.length);
        try {
          const bytes = new Uint8Array(memory.buffer);
          let end = outputPtr;
          while (end < bytes.length && bytes[end] !== 0) end++;
          if (end === bytes.length) throw new Error('PQSB WASM returned an unterminated response.');
          const result = JSON.parse(decoder.decode(bytes.subarray(outputPtr, end)));
          if (result.error) throw new Error(result.error);
          return result;
        } finally { pqsb_free_result(outputPtr); }
      } finally { pqsb_dealloc(inputPtr, input.length); }
    },
  });
}
