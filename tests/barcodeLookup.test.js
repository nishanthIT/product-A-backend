import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { getPrisma, resetDatabase, seedBase, startApp } from './helpers/harness.js';
import { resolveProductBarcode } from '../src/services/productBarcodes.js';

let db, app, seed, token;
before(async () => {
  await resetDatabase(); db = await getPrisma(); seed = await seedBase(db); app = await startApp();
  token = (await app.login(seed.a.owner.email, seed.password)).token;
});
after(async () => { await app?.close(); await db?.$disconnect(); });

test('legacy barcode index exists and exact lookup still returns current price fields', async () => {
  const indexes = await db.$queryRaw`SELECT indexname FROM pg_indexes WHERE tablename = 'Product' AND indexname = 'Product_caseBarcode_idx'`;
  assert.equal(indexes.length, 1);
  const scan = await app.request('GET', `/products/barcode/${seed.product.barcode}`, { token });
  assert.equal(scan.status, 200);
  assert.equal(scan.body.data.id, seed.product.id);
  assert.equal(scan.body.data.shops[0].price, 1.25);
  assert.match(scan.headers['server-timing'], /barcode-db;dur=\d+\.\d+/);
  await db.productAtShop.updateMany({ where: { productId: seed.product.id }, data: { price: 4.25, offerPrice: 3.5, offerExpiryDate: new Date(Date.now() + 60000) } });
  const updated = await app.request('GET', `/products/barcode/${seed.product.barcode}`, { token });
  assert.equal(updated.body.data.shops[0].price, 3.5);
  assert.equal(updated.body.data.shops[0].originalPrice, 4.25);
  assert.equal(updated.body.data.shops[0].hasActiveOffer, true);
});

test('candidate union collapses multiple matching paths for the same product', async () => {
  await db.product.update({ where: { id: seed.product.id }, data: { caseBarcode: seed.product.barcode } });
  const found = await resolveProductBarcode(db, seed.product.barcode);
  assert.equal(found.id, seed.product.id);
  assert.equal(found.barcodeMatchType, 'unit');
  const collision = await db.product.create({ data: { title: 'Collision', caseBarcode: seed.product.barcode } });
  await assert.rejects(resolveProductBarcode(db, seed.product.barcode), { code: 'AMBIGUOUS_BARCODE', statusCode: 409 });
  await db.product.delete({ where: { id: collision.id } });
});

test('lookup remains authenticated and rejects an unauthorized shop selection', async () => {
  const path = `/products/barcode/${seed.product.barcode}`;
  assert.equal((await app.request('GET', path)).status, 401);
  assert.equal((await app.request('GET', path, { token, shopId: seed.b.shop.id })).status, 403);
  const missing = await app.request('GET', '/products/barcode/unknown-product-code', { token });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'PRODUCT_NOT_FOUND');
  assert.match(missing.headers['server-timing'], /barcode-db;dur=/);
});

test('5000166014793 resolves through the authenticated identity endpoint for EAN and padded GTIN', async () => {
  const product = await db.product.create({ data: { title: 'Pedigree Adult Wet Dog Food Original In Loaf Can — 400 g',
    barcode: '5000166014793', caseBarcode: '5000166137430', packetSize: '400 g', category: 'Pet Food' } });
  await db.productPackaging.create({ data: { productId: product.id, caseBarcode: '5000166137430', caseGtin: '05000166137430',
    unitsPerCase: 12, packageSize: '400g', packageSizeKey: '400g', packing: 'case', source: 'test', sourceReferences: {} } });
  for (const barcode of ['5000166014793', '05000166014793', '5000166137430']) {
    const response = await app.request('GET', `/products/barcode/${barcode}?projection=identity`, { token });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.data.id, product.id);
    assert.equal(response.body.catalogProduct.barcode, '5000166014793');
    assert.equal(response.body.catalogProduct.packagingConfigurations.length, 1);
    assert.equal(response.body.data.shops, undefined); assert.equal(response.body.data.rrp, undefined);
  }
});
