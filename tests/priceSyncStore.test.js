import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQuantityPrices } from '../scripts/lib/priceSyncStore.js';

test('single purchase price and actual provided case tiers remain separate', () => {
  assert.deepEqual(buildQuantityPrices({ unitPrice: '5.33', quantityPrices: [{ quantity: 6, price: '31.99' }, { quantity: 12, price: '62.00' }] }), [
    { quantity: 1, price: '5.33' }, { quantity: 6, price: '31.99' }, { quantity: 12, price: '62.00' },
  ]);
});
test('identical quantity prices deduplicate; conflicting totals are rejected', () => {
  assert.equal(buildQuantityPrices({ unitPrice: '1.00', quantityPrices: [{ quantity: 6, price: '5.00' }, { quantity: 6, price: '5.00' }] }).length, 2);
  assert.throws(() => buildQuantityPrices({ unitPrice: '1.00', quantityPrices: [{ quantity: 6, price: '5.00' }, { quantity: 6, price: '6.00' }] }), { code: 'CONFLICTING_QUANTITY_PRICE' });
});
test('invalid prices and quantities cannot enter the persistence plan', () => {
  for (const value of ['0', '-1', '1.001', 'NaN', null]) assert.throws(() => buildQuantityPrices({ unitPrice: value }), { code: 'INVALID_PRICE' });
  for (const quantity of [0, -1, 1.5, '6']) assert.throws(() => buildQuantityPrices({ unitPrice: '1.00', quantityPrices: [{ quantity, price: '5.00' }] }), { code: 'INVALID_QUANTITY' });
});
