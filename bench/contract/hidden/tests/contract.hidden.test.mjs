import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOrder } from '../src/orders.js';
import { orderLink, parseOrderLink } from '../src/links.js';
import { findOrder } from '../src/search.js';
import { orderTitle } from '../src/ui.js';

test('hidden: ids are padded to six digits everywhere', () => {
  const order = createOrder(42, []);
  assert.equal(order.id, 'ORD-000042');
  assert.equal(orderTitle(order), 'Заказ ORD-000042');
  assert.equal(findOrder([order], 'ord-000042'), order);
  assert.equal(parseOrderLink(orderLink(order)), 42);
});
