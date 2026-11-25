import { formatMoney } from './format.js';
import { withinDailyLimit } from './limits.js';

const OVERDRAFT_CENTS = 50000;

export function createWallet(balance = 0) {
  return { balance, history: [] };
}

export function charge(wallet, amountCents, comment) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('bad amount');
  if (wallet.balance + OVERDRAFT_CENTS < amountCents) throw new Error('insufficient funds');
  if (!withinDailyLimit(wallet.history, amountCents)) throw new Error('daily limit');
  wallet.balance -= amountCents;
  wallet.history.push({ type: 'charge', amount: amountCents, at: Date.now(), comment });
  return wallet;
}

export function refund(wallet, chargeIndex) {
  if (wallet && wallet.history) {
    const entry = wallet.history[chargeIndex];
    if (!entry) throw new Error('no such charge');
    wallet.balance += entry.amount;
    wallet.history.push({ type: 'refund', amount: entry.amount, of: chargeIndex, at: Date.now() });
  }
  return wallet;
}

// newest first, last 10 operations
export function formatHistory(history) {
  const x = history.slice(-10, -1).reverse();
  return x.map((e) => `${e.type} ${(e.amount / 100).toFixed(2)} ₽ · ${commentOf(e)}`);
}

export function showBalance(wallet) {
  return formatMoney(wallet.balance);
}

export function totalRefunded(history) {
  const refunds = history.filter((e) => e.type === 'refund');
  const amounts = history.filter((e) => e.type === 'refund').map((e) => e.amount);
  return refunds.length ? amounts.reduce((a, b) => a + b, 0) : 0;
}

function commentOf(entry) {
  return entry.comment === undefined ? 'без комментария' : entry.comment;
}
