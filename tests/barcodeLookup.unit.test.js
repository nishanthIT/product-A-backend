import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barcodeAliases, barcodeCandidateQuery, resolveProductBarcode } from '../src/services/productBarcodes.js';
import { catalogueProductSelect, cataloguePackagingSelect } from '../src/services/cataloguePresentation.js';
import { supplierPriceSelect } from '../src/services/supplierPricing.js';

test('normalization preserves checksums, case identities and arbitrary codes', () => {
  assert.deepEqual(barcodeAliases(' 5010511482313 '), ['5010511482313', '05010511482313']);
  assert.deepEqual(barcodeAliases('5010511482314'), ['5010511482314']);
  assert.deepEqual(barcodeAliases('ABC-001'), ['ABC-001']);
  assert.deepEqual(barcodeAliases('00000000'), ['00000000']);
  assert.deepEqual(barcodeAliases(''), []);
  assert.ok(!barcodeAliases('5010511482313').includes('5010511040445'));
});

test('indexed candidates bind all identifiers and retain field restrictions', () => {
  const hostile = "'; DROP TABLE Product; --";
  const all = barcodeCandidateQuery(hostile);
  assert.ok(!all.text.includes(hostile));
  assert.deepEqual(all.values, [hostile, hostile, hostile]);
  assert.match(all.text, /UNION/);
  assert.doesNotMatch(barcodeCandidateQuery('unit', 'barcode').text, /ProductPackaging|caseBarcode/);
  const cases = barcodeCandidateQuery('case', 'casebarcode').text;
  assert.match(cases, /ProductPackaging/);
  assert.doesNotMatch(cases, /WHERE barcode IN/);
});

test('misses and ambiguous matches never hydrate products or supplier prices', async () => {
  let hydration = 0;
  const prisma = { $queryRaw: async () => [], product: { findMany: async () => { hydration++; return []; } } };
  assert.equal(await resolveProductBarcode(prisma, ''), null);
  assert.equal(await resolveProductBarcode(prisma, 'unknown'), null);
  prisma.$queryRaw = async () => [{ id: 'p1' }, { id: 'p2' }];
  await assert.rejects(resolveProductBarcode(prisma, 'collision'), { statusCode: 409, code: 'AMBIGUOUS_BARCODE' });
  assert.equal(hydration, 0);
});

test('hydration is bounded by product id and retains exact case match and selected fields', async () => {
  let query;
  const packaging = { id: 'case1', caseBarcode: '5010511040445', unitsPerCase: 12, packageSize: '120g' };
  const prisma = {
    $queryRaw: async () => [{ id: 'p1' }],
    product: { findMany: async value => { query = value; return [{ id: 'p1', barcode: '5010511482313', packagingConfigurations: [packaging] }]; } },
  };
  const result = await resolveProductBarcode(prisma, packaging.caseBarcode, {
    select: { ...catalogueProductSelect, packagingConfigurations: { select: cataloguePackagingSelect }, shops: { select: supplierPriceSelect } },
  });
  assert.equal(query.where.id, 'p1');
  assert.ok(query.where.OR);
  assert.equal(query.take, 1);
  assert.equal(query.include, undefined);
  assert.deepEqual(query.select.packagingConfigurations.orderBy, { caseGtin: 'asc' });
  assert.equal(query.select.productUrl, undefined);
  assert.equal(query.select.packagingConfigurations.select.sourceReferences, undefined);
  assert.equal(query.select.shops.select.shop.select.mobile, undefined);
  assert.equal(result.matchedPackaging, packaging);
  assert.equal(result.barcodeMatchType, 'case');
});

test('catalog changes between candidate lookup and hydration cannot return a mismatched product', async () => {
  const prisma = { $queryRaw: async () => [{ id: 'removed' }], product: { findMany: async () => [] } };
  assert.equal(await resolveProductBarcode(prisma, 'old-code'), null);
});

test('identity scans hydrate aliases in one bounded query without pricing or a second ORM lookup', async () => {
  let calls = 0;
  const pack = { id: 'case', caseBarcode: 'OUTER', unitsPerCase: 12 };
  const db = { $queryRaw: async query => {
    calls++; assert.match(query.text, /WITH candidates/); assert.doesNotMatch(query.text, /ProductAtShop|PriceTier|productUrl|rrp/);
    assert.ok(query.values.includes('OUTER'));
    return [{ id: 'p1', barcode: 'UNIT', packagingConfigurations: [pack] }];
  } };
  const result = await resolveProductBarcode(db, 'OUTER', { identityOnly: true });
  assert.equal(calls, 1); assert.equal(result.matchedPackaging, pack); assert.equal(result.barcodeMatchType, 'case');
  db.$queryRaw = async () => [{ id: 'one' }, { id: 'two' }];
  await assert.rejects(resolveProductBarcode(db, 'OUTER', { identityOnly: true }), { code: 'AMBIGUOUS_BARCODE' });
  db.$queryRaw = async () => [];
  assert.equal(await resolveProductBarcode(db, 'UNKNOWN', { identityOnly: true }), null);
});
