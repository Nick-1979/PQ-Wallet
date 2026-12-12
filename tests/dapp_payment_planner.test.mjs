import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseDappPaymentInputs, MAX_DAPP_PAYMENT_INPUTS } from '../src/dapp-payment-planner.js';

const estimateFee = (locks) => locks.length * 100;
const supportsMulti = () => true;
const makeLock = (id, value) => ({
  id,
  signatureVersion: 2,
  lock: { sighashType: 0x81 },
  confirmedUtxos: [{ value }],
});

test('dApp payment planner never selects more than the signer input limit', () => {
  let largestFeeInputCount = 0;
  const fee = (locks) => {
    largestFeeInputCount = Math.max(largestFeeInputCount, locks.length);
    return locks.length * 100;
  };
  const locks = Array.from({ length: MAX_DAPP_PAYMENT_INPUTS + 1 }, (_, index) => makeLock(`lock-${index}`, 1_000));

  assert.throws(
    () => chooseDappPaymentInputs(locks, 20_000, { estimateFee: fee, supportsMulti }),
    /within the 16-input limit/,
  );
  assert.equal(largestFeeInputCount, MAX_DAPP_PAYMENT_INPUTS);
});

test('dApp payment planner can fund a payment within the signer input limit', () => {
  const locks = Array.from({ length: MAX_DAPP_PAYMENT_INPUTS }, (_, index) => makeLock(`lock-${index}`, 2_000));
  const plan = chooseDappPaymentInputs(locks, 10_000, { estimateFee, supportsMulti });
  assert.equal(plan.locks.length, 6);
  assert.equal(plan.total, 12_000);
});

test('dApp payment planner ignores committed vaults when selecting inputs', () => {
  const locks = [
    { ...makeLock('committed', 100_000), spendCommitment: { txid: 'signed' } },
    makeLock('available', 2_000),
  ];
  const plan = chooseDappPaymentInputs(locks, 1_000, { estimateFee, supportsMulti });
  assert.deepEqual(plan.locks.map((lock) => lock.id), ['available']);
});
