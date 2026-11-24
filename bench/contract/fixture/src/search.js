import { ORDER_PREFIX } from './config.js';

export function findOrder(orders, query) {
  const wanted = query.trim().toUpperCase();
  return orders.find((order) => `${ORDER_PREFIX}${order.number}` === wanted) || null;
}
