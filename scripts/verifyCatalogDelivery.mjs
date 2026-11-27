// Read-only live catalog service -> real application SQLite store -> reopened
// offline lookup. This is host verification, not a claim about a physical phone.
import 'dotenv/config';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { catalogDatabase, catalogPage } from '../src/services/catalogSync.js';
import { SqliteCatalogStore } from '../../paymi_v2/src/features/products/catalog-store.ts';
import { CatalogLookup } from '../../paymi_v2/src/features/products/catalog-lookup.ts';

const file = `/tmp/paymi-catalog-delivery-${Date.now()}.db`, scope = 'verification';
let sqlite;
const open = () => {
  sqlite = new DatabaseSync(file);
  return new SqliteCatalogStore({ execAsync: async sql => sqlite.exec(sql),
    runAsync: async (sql, ...values) => sqlite.prepare(sql).run(...values),
    getFirstAsync: async (sql, ...values) => sqlite.prepare(sql).get(...values) || null,
    getAllAsync: async (sql, ...values) => sqlite.prepare(sql).all(...values) });
};
const db = catalogDatabase(), pages = [];
try {
  let store = open(), candidate;
  for (let n = 0; n < 2; n++) {
    const cursor = await store.cursor(scope), began = performance.now();
    const page = await catalogPage(db, { userType: 'CUSTOMER' }, { cursor, limit: 250, projection: 'identity' });
    const fetched = performance.now();
    for (const row of page.changes) if (row.product) {
      for (const field of ['rrp', 'shops', 'priceTiers', 'priceInput', 'bundles', 'lowestPrice']) assert.equal(Object.hasOwn(row.product, field), false);
      candidate ||= row.product.barcode ? row.product : null;
    }
    await store.apply(scope, cursor, page);
    assert.equal(await store.cursor(scope), page.nextCursor);
    pages.push({ changes: page.changes.length, nextCursor: page.nextCursor, hasMore: page.hasMore,
      serviceMs: Math.round(fetched - began), saveMs: Math.round(performance.now() - fetched) });
    if (!page.hasMore) break;
  }
  assert.ok(candidate, 'The first catalog pages must contain a scannable product');
  sqlite.close(); store = open();
  const timings = []; let remoteCalls = 0;
  const engine = new CatalogLookup({ store: async () => store,
    context: () => ({ scope, generation: 1, expiresAt: Date.now() + 60_000 }), online: () => false,
    remote: async () => { remoteCalls++; throw new Error('Offline lookup must not fetch'); }, used() {},
  });
  for (let n = 0; n < 20; n++) {
    const began = performance.now();
    assert.equal((await engine.lookup(candidate.barcode)).id, candidate.id);
    timings.push(performance.now() - began);
  }
  const search = await store.search(scope, candidate.title.split(/\s+/).slice(0, 2).join(' '));
  assert.ok(search.some(product => product.id === candidate.id));
  assert.equal(remoteCalls, 0);
  const sorted = timings.sort((a, b) => a - b), report = {
    verifiedAt: new Date().toISOString(), environment: 'host SQLite using the live read-only catalog service; not a phone measurement',
    pages, storage: await store.stats(scope), complete: await store.isComplete(scope),
    reopenedOffline: { lookups: timings.length, remoteCalls, p95Ms: Number(sorted[Math.ceil(sorted.length * .95) - 1].toFixed(3)), searchFound: true },
    identityOnly: true,
  };
  await fs.writeFile('docs/evidence/catalog-delivery-2026-11-27.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} catch (error) { console.error(JSON.stringify({ verified: false, code: error.code || error.name,
  relation: error.code === '42P01' ? error.message?.match(/relation "([A-Za-z_][A-Za-z0-9_]*)"/)?.[1] : undefined,
  message: error.name === 'AssertionError' ? error.message : undefined })); process.exitCode = 1; }
finally { sqlite?.close(); await db.end(); }
