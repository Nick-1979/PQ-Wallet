import test from 'node:test';
import assert from 'node:assert/strict';
import { randomIntegerBelow } from '../src/secure-random.js';

test('randomIntegerBelow rejects the biased low tail before mapping', () => {
  const values = [0, 0xffff_ffff];
  let calls = 0;
  const source = {
    getRandomValues(target) {
      target[0] = values[calls++];
      return target;
    },
  };

  assert.equal(randomIntegerBelow(3, source), 2);
  assert.equal(calls, 2);
});

test('randomIntegerBelow returns values in the requested range', () => {
  const source = { getRandomValues: (target) => { target[0] = 0x8000_0000; return target; } };
  assert.equal(randomIntegerBelow(0x8000_0000, source), 0x4000_0000);
});

test('randomIntegerBelow rejects invalid bounds and non-cryptographic sources', () => {
  assert.throws(() => randomIntegerBelow(0), RangeError);
  assert.throws(() => randomIntegerBelow(0x1_0000_0001), RangeError);
  assert.throws(() => randomIntegerBelow(2, {}), /cryptographically secure/);
});
