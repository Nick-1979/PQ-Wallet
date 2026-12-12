import { isValidSegwitAddress } from './bitcoin-address.js';

export function canonicalDappPaymentAddress(address, networkId) {
  if (!isValidSegwitAddress(address, networkId)) return null;
  return address.toLowerCase();
}

export function dappPaymentResultMatches(item, payment) {
  if (!item || !payment || !['mainnet', 'testnet4'].includes(item.networkId)) return false;
  const canonicalAddress = canonicalDappPaymentAddress(payment.address, item.networkId);
  return Boolean(canonicalAddress)
    && String(item.address || '').toLowerCase() === canonicalAddress
    && Number(item.amountSats) === Number(payment.amountSats)
    && (!payment.networkId || item.networkId === payment.networkId);
}

export function dappPaymentResultKey(origin, clientRequestId) {
  return `${origin}:${clientRequestId}`;
}

export function recoverDappPaymentCommitment(entries, { origin, clientRequestId, payment }) {
  const matching = entries
    .map(([, lock]) => lock.spendCommitment)
    .filter((commitment) => commitment?.origin === origin
      && commitment.clientRequestId === clientRequestId
      && typeof commitment.signedTransactionHex === 'string'
      && typeof commitment.txid === 'string');
  if (!matching.length) return null;
  const saved = matching[0];
  if (matching.some((commitment) => commitment.txid !== saved.txid
    || commitment.signedTransactionHex !== saved.signedTransactionHex)) {
    throw new Error('Poqum found conflicting signed transactions for this payment key. Contact Poqum support before retrying.');
  }
  const item = {
    origin,
    clientRequestId,
    address: saved.destination,
    amountSats: saved.amountSats,
    networkId: saved.networkId,
  };
  if (!dappPaymentResultMatches(item, payment)) {
    throw new Error('This idempotencyKey was already used for a different payment. Choose a new key.');
  }
  return { ...item, requestId: saved.requestId, txid: saved.txid, signedTransactionHex: saved.signedTransactionHex };
}

export function reusableDappPaymentCommitment(entries, { requestId, lockIds, txid, signedTransactionHex }) {
  const matching = entries.filter(([, lock]) => lock.spendCommitment?.requestId === requestId);
  if (!matching.length) return null;
  const commitment = matching.find(([, lock]) => lock.spendCommitment.signedTransactionHex)?.[1]?.spendCommitment;
  const expectedLockIds = Array.isArray(commitment?.lockIds)
    ? [...commitment.lockIds].sort()
    : matching.map(([id]) => id).sort();
  const requestedLockIds = [...lockIds].sort();
  if (!commitment || commitment.txid !== txid || commitment.signedTransactionHex !== signedTransactionHex
    || expectedLockIds.length !== requestedLockIds.length
    || expectedLockIds.some((id, index) => id !== requestedLockIds[index])) {
    throw new Error('This dApp payment request is already committed to a different signed transaction. Return the saved transaction or reject the request.');
  }
  return { lockIds: commitment.lockIds || expectedLockIds, txid, state: commitment.state || 'signed' };
}
