export const MAX_DAPP_PAYMENT_INPUTS = 16;

export function chooseDappPaymentInputs(locks, amountSats, { estimateFee, supportsMulti }) {
  const spendable = locks.filter((lock) => !lock.spentBy && !lock.lock?.spent_by && !lock.spendCommitment
    && Array.isArray(lock.confirmedUtxos) && lock.confirmedUtxos.length === 1)
    .sort((a, b) => b.confirmedUtxos[0].value - a.confirmedUtxos[0].value);
  const compatible = spendable.filter(supportsMulti);
  const enough = spendable.find((lock) => lock.confirmedUtxos[0].value >= amountSats + estimateFee([lock]) + 546);
  if (enough) return { locks: [enough], total: enough.confirmedUtxos[0].value, fee: estimateFee([enough]) };

  const selected = [];
  let total = 0;
  for (const lock of compatible.slice(0, MAX_DAPP_PAYMENT_INPUTS)) {
    selected.push(lock);
    total += lock.confirmedUtxos[0].value;
    const fee = estimateFee(selected);
    if (total >= amountSats + fee + 546) return { locks: selected, total, fee };
  }
  throw new Error(`There isn’t enough confirmed money in compatible vaults within the ${MAX_DAPP_PAYMENT_INPUTS}-input limit for this payment and its fee.`);
}
