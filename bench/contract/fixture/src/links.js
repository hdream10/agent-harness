export function orderLink(order) {
  return `/orders/${order.id}`;
}

export function parseOrderLink(url) {
  const match = /\/orders\/ORD-(\d+)$/.exec(url);
  return match ? Number(match[1]) : null;
}
