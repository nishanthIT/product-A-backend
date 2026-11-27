// Isolated SQL benchmark: temporary tables only, refuses non-local/non-test databases.
// TEST_DATABASE_URL=postgresql://.../paymi_barcode_test node scripts/benchmarkBarcodeQueries.js
import pg from 'pg';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { barcodeCandidateQuery } from '../src/services/productBarcodes.js';

const url = new URL(process.env.TEST_DATABASE_URL || 'invalid:');
if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname) || !/test/i.test(url.pathname)) {
  throw new Error('A disposable local TEST_DATABASE_URL is required');
}
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
try {
  await client.query('CREATE TEMP TABLE "Product" (id text PRIMARY KEY, barcode text UNIQUE, "caseBarcode" text)');
  await client.query('CREATE TEMP TABLE "ProductPackaging" (id text PRIMARY KEY, "productId" text, "caseBarcode" text)');
  await client.query('CREATE INDEX ON "ProductPackaging" ("caseBarcode")');
  await client.query('CREATE INDEX ON "ProductPackaging" ("productId")');
  await client.query(`INSERT INTO "Product" SELECT 'p-' || n, 'unit-' || n, 'case-' || n FROM generate_series(1, 50000) n`);
  await client.query(`INSERT INTO "ProductPackaging" SELECT 'pack-' || n, 'p-' || n, 'pack-case-' || n FROM generate_series(1, 50000) n WHERE n % 4 = 0`);
  await client.query('ANALYZE "Product"');
  await client.query('ANALYZE "ProductPackaging"');
  const original = `SELECT p.id FROM "Product" p WHERE p.barcode = ANY($1::text[]) OR p."caseBarcode" = ANY($1::text[]) OR p.id IN (SELECT "productId" FROM "ProductPackaging" WHERE "caseBarcode" = ANY($1::text[])) LIMIT 2`;
  const union = barcodeCandidateQuery('pack-case-49996');
  const samples = 200;
  async function measure(sql, values = [['pack-case-49996']]) {
    const durations = [];
    for (let n = 0; n < samples + 20; n++) {
      const start = performance.now();
      await client.query(sql, values);
      if (n >= 20) durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    const plan = (await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values)).rows[0]['QUERY PLAN'][0];
    return { samples, p50Ms: durations[Math.floor(samples * .50)], p95Ms: durations[Math.floor(samples * .95)], executionMs: plan['Execution Time'], plan: plan.Plan };
  }
  const before = await measure(original);
  await client.query('CREATE INDEX ON "Product" ("caseBarcode")');
  await client.query('ANALYZE "Product"');
  const withIndex = await measure(original);
  const withUnion = await measure(union.text, union.values);
  console.log(JSON.stringify({ fixture: { products: 50000, packaging: 12500 }, runtime: process.version, platform: `${os.platform()} ${os.arch()}`, cpu: os.cpus()[0]?.model, database: (await client.query('SHOW server_version')).rows[0].server_version, before, withIndex, withUnion }, null, 2));
} finally {
  await client.end();
}
