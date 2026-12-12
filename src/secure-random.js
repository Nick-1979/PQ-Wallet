const UINT32_RANGE = 0x1_0000_0000n;
const UINT32_MASK = 0xffff_ffffn;

export function randomIntegerBelow(maxExclusive, cryptoApi = globalThis.crypto) {
  if (!Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > 0x1_0000_0000) {
    throw new RangeError('Random integer bound must be between 1 and 2^32.');
  }
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('A cryptographically secure random source is required.');
  }

  const bound = BigInt(maxExclusive);
  const rejectionLimit = Number(UINT32_RANGE % bound);
  while (true) {
    const value = cryptoApi.getRandomValues(new Uint32Array(1))[0];
    const product = BigInt(value) * bound;
    const lowWord = Number(product & UINT32_MASK);
    if (lowWord < rejectionLimit) continue;
    return Number(product >> 32n);
  }
}
