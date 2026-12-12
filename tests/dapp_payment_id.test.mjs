import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDappPaymentAddress, dappPaymentResultKey, dappPaymentResultMatches } from '../src/dapp-payment-id.js';

const address = 'tb1qd0qrkwwvtjtuumn9rjktcpzvcnwkgey8rc4rku';

test('canonical payment address accepts all-uppercase SegWit but rejects mixed case', () => {
  assert.equal(canonicalDappPaymentAddress(address.toUpperCase(), 'testnet4'), address);
  assert.equal(canonicalDappPaymentAddress(address.replace('tb1', 'Tb1'), 'testnet4'), null);
});

test('cached payment result matches equivalent uppercase recipient spelling', () => {
  const cached = { networkId: 'testnet4', address, amountSats: 1234 };
  assert.equal(dappPaymentResultMatches(cached, {
    address: address.toUpperCase(), amountSats: 1234, networkId: 'testnet4',
  }), true);
  assert.equal(dappPaymentResultMatches(cached, {
    address, amountSats: 1235, networkId: 'testnet4',
  }), false);
  assert.equal(dappPaymentResultMatches(cached, {
    address, amountSats: 1234, networkId: 'mainnet',
  }), false);
});

test('result key is scoped to the requesting origin and stable request key', () => {
  assert.equal(dappPaymentResultKey('https://example.test', 'order-1'), 'https://example.test:order-1');
  assert.notEqual(dappPaymentResultKey('https://example.test', 'order-1'), dappPaymentResultKey('https://other.test', 'order-1'));
});
