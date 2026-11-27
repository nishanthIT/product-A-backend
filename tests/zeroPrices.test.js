import test from 'node:test';
import assert from 'node:assert/strict';
import { getEffectivePrice, lowestPriced, presentSupplierPrice } from '../src/services/supplierPricing.js';

test('zero and invalid supplier prices are unavailable while positive prices win regardless of order', () => {
  for (const price of [0, '0', null, undefined, -1, NaN, Infinity]) {
    const value = getEffectivePrice({ price });
    assert.equal(value.price, null); assert.equal(value.unitPrice, null);
    assert.equal(lowestPriced([{ id: 'missing', price }, { id: 'known', price: 2 }]).id, 'known');
    assert.equal(lowestPriced([{ id: 'known', price: 2 }, { id: 'missing', price }]).id, 'known');
  }
  assert.equal(lowestPriced([{ price: 0 }, { price: null }]), null);
});
test('zero offers do not replace a positive regular price and positive offers can have an unknown regular', () => {
  const expiry = '2999-01-01';
  assert.equal(getEffectivePrice({ price: 3, offerPrice: 0, offerExpiryDate: expiry }).price, 3);
  const knownOffer = getEffectivePrice({ price: 0, offerPrice: 2, offerExpiryDate: expiry });
  assert.equal(knownOffer.price, 2); assert.equal(knownOffer.originalPrice, null);
  assert.equal(getEffectivePrice({ price: 0, offerPrice: 2, offerExpiryDate: '2000-01-01' }).price, null);
  assert.equal(getEffectivePrice({ price: 8, shop: { name: 'Unknown Shop' } }).price, null);
});
test('zero quantity tiers are not presented as free purchase options', () => {
  const result = presentSupplierPrice({ price: 0, priceTiers: [{ quantity: 2, price: 0 }, { quantity: 4, price: 6 }] });
  assert.equal(result.price, null); assert.deepEqual(result.priceTiers.map(t => t.price), [6]);
});
