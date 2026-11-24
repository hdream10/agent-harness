import { formatMoney } from './format.js';

export function createWallet(balance = 0) {
  return { balance, history: [] };
}

export function charge(wallet, amountCents) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('bad amount');
  if (wallet.balance < amountCents) throw new Error('insufficient funds');
  wallet.balance -= amountCents;
  wallet.history.push({ type: 'charge', amount: amountCents, at: Date.now() });
  return wallet;
}

export function formatHistory(history) {
  return history.map((e) => `${e.type} ${formatMoney(e.amount)}`);
}

export function showBalance(wallet) {
  return formatMoney(wallet.balance);
}
