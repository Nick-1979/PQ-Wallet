import assert from 'node:assert/strict';
import test from 'node:test';
import { reusableDappPaymentCommitment } from '../src/dapp-payment-id.js';

const txid = 'a'.repeat(64);
const signedTransactionHex = '01000000'.repeat(13);
const committedLocks = [
  ['vault-a', { spendCommitment: { requestId: 'request-1', txid, signedTransactionHex, lockIds: ['vault-a', 'vault-b'], state: 'signed' } }],
  ['vault-b', { spendCommitment: { requestId: 'request-1', txid, lockIds: ['vault-a', 'vault-b'], state: 'signed' } }],
];

test('same dApp request can reuse only its exact committed transaction and inputs', () => {
  assert.deepEqual(reusableDappPaymentCommitment(committedLocks, {
    requestId: 'request-1', lockIds: ['vault-b', 'vault-a'], txid, signedTransactionHex,
  }), { lockIds: ['vault-a', 'vault-b'], txid, state: 'signed' });
});

test('same dApp request cannot commit a different transaction or input set', () => {
  assert.throws(() => reusableDappPaymentCommitment(committedLocks, {
    requestId: 'request-1', lockIds: ['vault-a', 'vault-b'], txid: 'b'.repeat(64), signedTransactionHex,
  }), /already committed to a different signed transaction/);
  assert.throws(() => reusableDappPaymentCommitment(committedLocks, {
    requestId: 'request-1', lockIds: ['vault-a'], txid, signedTransactionHex,
  }), /already committed to a different signed transaction/);
});

test('uncommitted dApp request may create its first signing commitment', () => {
  assert.equal(reusableDappPaymentCommitment(committedLocks, {
    requestId: 'request-2', lockIds: ['vault-c'], txid, signedTransactionHex,
  }), null);
});
