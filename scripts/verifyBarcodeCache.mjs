// Read-only configured catalog -> actual barcode controller -> mobile SQLite
// -> closed/reopened offline lookup. Host evidence, not a physical-device test.
import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { SqliteCatalogStore } from '../../paymi_v2/src/features/products/catalog-store.ts';
import { CatalogLookup } from '../../paymi_v2/src/features/products/catalog-lookup.ts';
import { normalizeBarcode } from '../../paymi_v2/src/features/products/barcode.ts';

const barcode = process.argv[2]?.trim();
assert.ok(barcode && barcode.length <= 200, 'Usage: node --import ../paymi_v2/scripts/register-ts-hook.mjs scripts/verifyBarcodeCache.mjs BARCODE');
setDefaultAutoSelectFamilyAttemptTimeout(3000);
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set('options', '-c default_transaction_read_only=on');
process.env.DATABASE_URL = url.toString();
const { default: db } = await import('../src/lib/prisma.js');
const { getProductByBarcode } = await import('../src/controller/addProduct.js');
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paymi-barcode-cache-'));
const file = path.join(directory, 'catalog.db'), scope = 'verification';
let sqlite;
const open = () => {
  sqlite = new DatabaseSync(file);
  return new SqliteCatalogStore({ execAsync: async sql => sqlite.exec(sql),
    runAsync: async (sql, ...args) => sqlite.prepare(sql).run(...args),
    getFirstAsync: async (sql, ...args) => sqlite.prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql, ...args) => sqlite.prepare(sql).all(...args) });
};
let remoteCalls = 0, controllerMs;
try {
  let store = open();
  const context = () => ({ scope, generation: 1, expiresAt: Date.now() + 60_000 });
  const engine = new CatalogLookup({ store: async () => store, context, online: () => true, used() {},
    remote: async scanned => {
      remoteCalls++;
      assert.equal(scanned, barcode);
      const start = performance.now();
      let status = 200, body;
      const response = { append() {}, status(value) { status = value; return this; }, json(value) { body = value; return this; } };
      await getProductByBarcode({ params: { barcode: scanned }, query: { projection: 'identity' }, user: { userType: 'CUSTOMER' } }, response);
      controllerMs = Math.round(performance.now() - start);
      assert.equal(status, 200, 'The configured catalog must contain this barcode');
      assert.equal(body.data.barcode, barcode);
      for (const field of ['rrp', 'shops', 'bundles', 'lowestPrice']) assert.equal(body.catalogProduct[field], undefined);
      return { scanned: body.data, canonical: body.catalogProduct };
    },
  });
  const first = await engine.lookup(barcode);
  // The UI returns before durable writing finishes. Observe that actual queued
  // write, rather than inserting a second copy from this verification script.
  let saved = null;
  for (let n = 0; n < 100; n++) {
    saved = await store.byBarcode(scope, barcode);
    if (saved) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(saved?.id, first.id);
  sqlite.close(); store = open();
  const offline = new CatalogLookup({ store: async () => store, context, online: () => false, used() {},
    remote: async () => { throw new Error('Offline scans must not call the server'); } });
  const times = [];
  for (let n = 0; n < 20; n++) {
    const start = performance.now();
    assert.equal((await offline.lookup(n % 2 ? normalizeBarcode(barcode) : barcode)).id, first.id);
    times.push(performance.now() - start);
  }
  assert.equal((await store.search(scope, barcode))[0].id, first.id);
  assert.equal((await store.browse(scope)).products[0].id, first.id);
  const report = {
    verifiedAt: new Date().toISOString(), barcode, productName: first.title,
    environment: 'configured database in read-only mode; actual barcode controller and mobile SQLite on host; excludes HTTP authentication and phone timing',
    found: true, serverFallbackCalls: remoteCalls, controllerMs,
    persistedAfterCloseAndReopen: true, offlineScans: times.length, offlineServerCalls: 0,
    offlineLookupP95Ms: Number(times.sort((a, b) => a - b)[18].toFixed(3)),
    localSearchAndBrowseFound: true, pricingExcluded: true, storage: await store.stats(scope, true),
  };
  await fs.writeFile('docs/evidence/barcode-cache-verification-2026-11-27.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(JSON.stringify({ verified: false, code: error.code ?? error.name,
    message: error.name === 'AssertionError' ? error.message : undefined }));
  process.exitCode = 1;
} finally {
  sqlite?.close(); await db.$disconnect();
  await fs.rm(directory, { recursive: true, force: true });
}
