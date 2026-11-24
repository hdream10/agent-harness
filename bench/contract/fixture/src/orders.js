import { ORDER_PREFIX } from './config.js';

export function orderId(number) {
  return `${ORDER_PREFIX}${number}`;
}

export function createOrder(number, items) {
  return { id: orderId(number), number, items, status: 'new' };
}
