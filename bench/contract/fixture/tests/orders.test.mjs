import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { createOrder } from '../src/orders.js';
import { findOrder } from '../src/search.js';
import { orderTitle } from '../src/ui.js';

const orders = JSON.parse(fs.readFileSync(new URL('./data/orders.json', import.meta.url), 'utf8'));

test('a new order gets an id', () => {
  assert.equal(createOrder(7, []).id, 'ORD-7');
});

test('an order is found by its id', () => {
  assert.equal(findOrder(orders, 'ord-42').number, 42);
});

test('the title shows the id', () => {
  assert.equal(orderTitle({ number: 7 }), 'Заказ ORD-7');
});
