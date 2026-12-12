import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverDappPaymentCommitment } from '../src/dapp-payment-id.js';

const origin = 'https://dapp.example';
const clientRequestId = 'order-42';
const address = 'tb1qd0qrkwwvtjtuumn9rjktcpzvcnwkgey8rc4rku';
const signedTransactionHex = '01000000'.repeat(13);
const commitment = {
  requestId: 'wallet-request-1',
  clientRequestId,
  origin,
  destination: address,
  amountSats: 1234,
  networkId: 'testnet4',
  txid: 'a'.repeat(64),
  signedTransactionHex,
};
const entries = [
  ['vault-a', { spendCommitment: commitment }],
  ['vault-b', { spendCommitment: { ...commitment, signedTransactionHex: undefined } }],
];

test('recovers the exact signed transaction by origin and dApp retry key', () => {
  assert.deepEqual(recoverDappPaymentCommitment(entries, {
    origin,
    clientRequestId,
    payment: { address: address.toUpperCase(), amountSats: 1234, networkId: 'testnet4' },
  }), {
    origin,
    clientRequestId,
    address,
    amountSats: 1234,
    networkId: 'testnet4',
    requestId: 'wallet-request-1',
    txid: 'a'.repeat(64),
    signedTransactionHex,
  });
});

test('does not recover a transaction for a different payment or origin', () => {
  assert.throws(() => recoverDappPaymentCommitment(entries, {
    origin,
    clientRequestId,
    payment: { address, amountSats: 1235, networkId: 'testnet4' },
  }), /already used for a different payment/);
  assert.equal(recoverDappPaymentCommitment(entries, {
    origin: 'https://other.example',
    clientRequestId,
    payment: { address, amountSats: 1234, networkId: 'testnet4' },
  }), null);
});

test('rejects conflicting signed bytes recorded for one dApp payment key', () => {
  const conflicting = [...entries, ['vault-c', {
    spendCommitment: { ...commitment, txid: 'b'.repeat(64), signedTransactionHex: '02000000'.repeat(13) },
  }]];
  assert.throws(() => recoverDappPaymentCommitment(conflicting, {
    origin,
    clientRequestId,
    payment: { address, amountSats: 1234, networkId: 'testnet4' },
  }), /conflicting signed transactions/);
});
