// Destructive ONLY to an explicitly named disposable local test database.
// TEST_DATABASE_URL=postgresql://.../paymi_barcode_benchmark_test node scripts/benchmarkBarcodeResolver.js
import assert from 'node:assert/strict';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { getPrisma, resetDatabase } from '../tests/helpers/harness.js';
import { barcodeAliases, barcodeWhere, resolveProductBarcode } from '../src/services/productBarcodes.js';
import { catalogueProductSelect, cataloguePackagingSelect, presentCatalogueProduct } from '../src/services/cataloguePresentation.js';
import { supplierPriceSelect, presentSupplierPrice } from '../src/services/supplierPricing.js';

const url = new URL(process.env.TEST_DATABASE_URL);
assert.equal(url.pathname, '/paymi_barcode_benchmark_test', 'Use the dedicated benchmark database, never the concurrently running regression database');
await resetDatabase();
const db = await getPrisma();
try {
  await db.$executeRawUnsafe('DROP INDEX IF EXISTS "Product_caseBarcode_idx"');
  await db.shop.createMany({ data: ['a', 'b'].map(id => ({ id: `bench-shop-${id}`, name: `Supplier ${id}`, address: 'Fixture', mobile: id, shopType: 'WHOLESALE' })) });
  await db.$executeRawUnsafe(`INSERT INTO "Product" (id,title,barcode,"caseBarcode",rrp,"productUrl")
    SELECT 'bench-'||n, 'Fixture product '||n, 'unit-'||n, 'case-'||n, 2.49, 'https://example.invalid/'||n FROM generate_series(1,50000) n`);
  await db.$executeRawUnsafe(`INSERT INTO "ProductPackaging" (id,"productId","caseBarcode","unitsPerCase","packageSize","packageSizeKey",packing,source,"sourceReferences")
    SELECT 'pack-'||n, 'bench-'||n, 'pack-case-'||n, 12, '500ml','500ml','12x500ml','fixture',jsonb_build_object('provenance',repeat('x',1024))
    FROM generate_series(1,50000) n WHERE n%4=0`);
  await db.$executeRawUnsafe(`INSERT INTO "ProductAtShop" (id,"productId","shopId",price,"offerPrice","offerExpiryDate")
    SELECT 'price-'||s.id||'-'||n, 'bench-'||n,s.id,1.25,1.1,now()+interval '1 day' FROM generate_series(1,50000) n CROSS JOIN "Shop" s`);
  await db.$executeRawUnsafe('ANALYZE "Product"');
  await db.$executeRawUnsafe('ANALYZE "ProductPackaging"');
  await db.$executeRawUnsafe('ANALYZE "ProductAtShop"');
  // Exact former resolver/hydration path from the repository baseline.
  async function before(code) {
    const rows = await db.product.findMany({ where: barcodeWhere(code), take: 2,
      include: { packagingConfigurations: { orderBy: { caseGtin: 'asc' } },
        shops: { where: { shop: { shopType: 'WHOLESALE' } }, include: { shop: true, priceTiers: true } } } });
    if (!rows.length) return null;
    assert.equal(rows.length, 1);
    const product = rows[0], aliases = barcodeAliases(code);
    const matchedPackaging = product.packagingConfigurations.find(p => aliases.includes(p.caseBarcode)) ?? null;
    return { ...product, matchedPackaging, barcodeMatchType: matchedPackaging ? 'case' : aliases.includes(product.barcode) ? 'unit' : 'legacy_case' };
  }
  const after = code => resolveProductBarcode(db, code, { select: {
    ...catalogueProductSelect, packagingConfigurations: { select: cataloguePackagingSelect },
    shops: { where: { shop: { shopType: 'WHOLESALE' } }, select: supplierPriceSelect },
  } });
  const present = product => product && JSON.parse(JSON.stringify({ ...presentCatalogueProduct(product),
    shops: product.shops.map(shop => presentSupplierPrice(shop, product.matchedPackaging)) }));
  async function measure(fn, code) {
    const samples = [];
    for (let i = 0; i < 110; i++) {
      const start = performance.now(); await fn(code);
      if (i >= 10) samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return { samples: samples.length, p50Ms: samples[49], p95Ms: samples[94] };
  }
  const codes = ['unit-49996', 'case-49996', 'pack-case-49996', 'unknown'];
  const baseline = {}, updated = {}, expected = new Map();
  for (const code of codes) { baseline[code] = await measure(before, code); expected.set(code, present(await before(code))); }
  const migration = await readFile(new URL('../prisma/migrations/20261113100000_product_barcode_lookup_index/migration.sql', import.meta.url), 'utf8');
  await db.$executeRawUnsafe(migration);
  await db.$executeRawUnsafe(migration); // Idempotent additive migration.
  for (const code of codes) {
    assert.deepEqual(present(await after(code)), expected.get(code));
    updated[code] = await measure(after, code);
  }
  console.log(JSON.stringify({ classification: 'Actual Prisma resolver on synthetic local PostgreSQL fixtures; no mobile/network/auth timings',
    host: { cpu: os.cpus()[0]?.model, platform: `${os.platform()} ${os.arch()}`, node: process.version },
    fixture: { products: 50000, cases: 12500, supplierRows: 100000 },
    database: (await db.$queryRaw`SHOW server_version`)[0].server_version,
    before: baseline, after: updated, responseParity: 'exact public response parity for unit, legacy case, packaging case and unknown',
    tradeoff: 'Indexed candidate selection adds one database round trip on hits; measure deployment RTT before claiming production latency gains.',
  }, null, 2));
} finally { await db.$disconnect(); }
