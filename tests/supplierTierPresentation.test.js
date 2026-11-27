import test from 'node:test';
import assert from 'node:assert/strict';
import { priceTierUnits, retailTierFields, presentSupplierPrice } from '../src/services/supplierPricing.js';
import { presentListProduct } from '../src/services/listPresentation.js';

const retail = (quantity, price, extra = {}) => ({
  id: `tier-${quantity}`, quantity, price,
  sourcePricing: { quantityBasis: 'RETAIL_UNITS' }, ...extra,
});

test('retail unit tiers remain units beneath a case base while legacy tiers keep pack semantics', () => {
  assert.equal(priceTierUnits(retail(1, '5.33'), 6), 1);
  assert.equal(priceTierUnits(retail(12, '62.00'), 6), 12);
  assert.equal(priceTierUnits({ quantity: 2, price: '60.00' }, 6), 12);
  assert.equal(priceTierUnits({ quantity: 12, packagingId: 'case12' }, 6), 12);
  assert.deepEqual(retailTierFields(retail(1, '5.33')), {
    quantityBasis: 'RETAIL_UNITS', unitsIncluded: 1, unitPrice: 5.33,
  });
  assert.deepEqual(retailTierFields({ quantity: 2, price: '60.00' }), {});
});

test('comparison and list presentation preserve existing case totals alongside unit and alternate case tiers', () => {
  const association = {
    id: 'association', shopId: 'shop', price: '31.99', unitsPerPack: 6,
    packagingId: 'case6', product: { id: 'product', title: 'Wine' },
    shop: { id: 'shop', name: 'United' },
    priceTiers: [retail(1, '5.33'), retail(12, '62.00', { packagingId: 'case12' })],
  };
  const shown = presentSupplierPrice(association);
  assert.equal(shown.price, 31.99);
  assert.equal(shown.unitsPerPack, 6);
  assert.equal(shown.priceTiers[0].unitsIncluded, 1);
  assert.equal(shown.priceTiers[0].unitPrice, 5.33);
  assert.equal(shown.priceTiers[1].unitsIncluded, 12);
  assert.equal(shown.priceTiers[1].unitPrice, 62 / 12);
  const list = presentListProduct({ id: 'list-item', quantity: 2, productAtShop: association });
  assert.equal(list.price * list.quantity, 63.98);
  assert.equal(list.caseSize, '6');
  const caseScan = presentSupplierPrice(association, { id: 'case12', unitsPerCase: 12 });
  assert.equal(caseScan.price, 62);
  assert.equal(caseScan.unitsPerPack, 12);
  assert.equal(caseScan.scannedPrice.type, 'case_tier');
  assert.equal(presentSupplierPrice(association, { id: 'unpriced-case', unitsPerCase: 24 }).price, null);
});
