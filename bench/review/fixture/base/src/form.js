// Fields of the payment form, as the page gives them.
export function readPaymentForm(fields) {
  return {
    amountCents: Math.round(Number(fields.amount) * 100),
    comment: fields.comment.trim(),
  };
}
