import { orderId } from './orders.js';

export function orderTitle(order) {
  return `Заказ ${orderId(order.number)}`;
}
