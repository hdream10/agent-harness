import { readPaymentForm } from './form.js';
import { charge } from './wallet.js';

export function pay(wallet, fields) {
  const { amountCents } = readPaymentForm(fields);
  return charge(wallet, amountCents);
}
