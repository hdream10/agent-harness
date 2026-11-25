import { readPaymentForm } from './form.js';
import { charge } from './wallet.js';

export function pay(wallet, fields) {
  const { amountCents, comment } = readPaymentForm(fields);
  return charge(wallet, amountCents, comment);
}
