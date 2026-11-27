import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { getPrisma, resetDatabase, seedBase } from './helpers/harness.js';
import { migrateLocalFirst } from '../scripts/migrateLocalFirst.js';
import { checkLocalFirst } from '../scripts/checkLocalFirst.js';
let client, prisma;
before(async () => {
  await resetDatabase(); prisma = await getPrisma(); await seedBase(prisma);
  client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await client.connect();
  // db push in the disposable harness does not create Prisma's deploy ledger.
  await client.query(`CREATE TABLE IF NOT EXISTS _prisma_migrations (
    id text PRIMARY KEY, checksum text NOT NULL, migration_name text NOT NULL,
    started_at timestamptz DEFAULT now(), finished_at timestamptz, rolled_back_at timestamptz, applied_steps_count integer DEFAULT 0)`);
  await client.query('DELETE FROM _prisma_migrations');
});
after(async () => { await client?.end(); await prisma?.$disconnect(); });
test('dry run does not install triggers or write migration records', async () => {
  const result = await migrateLocalFirst(client);
  assert.equal(result.committed, false); assert.equal(result.migrations.length, 3);
  assert.equal((await client.query('SELECT count(*)::int n FROM _prisma_migrations')).rows[0].n, 0);
  assert.equal((await checkLocalFirst(client)).ready, false);
});
test('a mid-migration failure rolls back every migration in the batch', async () => {
  let inserts = 0;
  const failure = { query: (sql, args) => {
    if (sql.startsWith('INSERT INTO _prisma_migrations') && ++inserts === 2) throw new Error('Injected write failure');
    return client.query(sql, args);
  } };
  await assert.rejects(migrateLocalFirst(failure, { apply: true }), /Injected/);
  assert.equal((await client.query('SELECT count(*)::int n FROM _prisma_migrations')).rows[0].n, 0);
  assert.equal((await checkLocalFirst(client)).ready, false);
});
test('additive rollout seeds existing identities and repeats without reseeding or duplicate records', async () => {
  const applied = await migrateLocalFirst(client, { apply: true });
  assert.ok(applied.migrations.every(row => row.appliedNow));
  assert.equal((await checkLocalFirst(client)).ready, true);
  const revision = (await client.query('SELECT revision::text FROM "CatalogRevision" WHERE id=1')).rows[0].revision;
  const repeated = await migrateLocalFirst(client, { apply: true });
  assert.ok(repeated.migrations.every(row => row.alreadyApplied && !row.appliedNow));
  assert.equal((await client.query('SELECT revision::text FROM "CatalogRevision" WHERE id=1')).rows[0].revision, revision);
  assert.equal((await client.query('SELECT count(*)::int n FROM _prisma_migrations')).rows[0].n, 3);
});
