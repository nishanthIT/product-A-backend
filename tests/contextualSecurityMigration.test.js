import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resetDatabase, getPrisma } from './helpers/harness.js';
import { migrateContextualSecurity, migrationName, contextualMigrationFailure } from '../scripts/migrateContextualSecurity.js';
import { verifyServiceSchema } from '../src/services/serviceReadiness.js';
let db;
beforeEach(async () => {
  await resetDatabase();
  db = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await db.connect();
  await db.query('DROP TABLE "SecurityIncident", "SecurityAccountState", "SecurityCandidate"');
  await db.query('DROP INDEX "CacheEntry_type_expiresAt_idx"');
  await db.query('CREATE TABLE _prisma_migrations (id TEXT PRIMARY KEY,checksum TEXT,migration_name TEXT,started_at TIMESTAMPTZ,finished_at TIMESTAMPTZ,rolled_back_at TIMESTAMPTZ,applied_steps_count INTEGER)');
});
after(async () => { await (await getPrisma()).$disconnect(); });
test('read-only migration preview, transactional apply and repeat apply preserve policy and account state', async () => {
  try {
    await assert.rejects(verifyServiceSchema(await getPrisma()), error => error.service === 'security' && error.meta?.table === 'SecurityIncident' && error.meta?.code === '42P01');
    const preview = await migrateContextualSecurity(db); assert.equal(preview.appliedNow, false); assert.equal(preview.tablesCreated.length, 3);
    assert.equal((await db.query('SELECT count(*)::int n FROM _prisma_migrations')).rows[0].n, 0);
    const applied = await migrateContextualSecurity(db, { apply: true }); assert.equal(applied.appliedNow, true);
    assert.equal((await verifyServiceSchema(await getPrisma())).security, 'ready', 'targeted migration must repair the actual missing-table startup check');
    await db.query(`INSERT INTO "SecurityPolicy" (id,values,"updatedAt","updatedBy") VALUES ('default','{"enforcementMode":1}',now(),1)`);
    const repeat = await migrateContextualSecurity(db, { apply: true });
    assert.equal(repeat.alreadyApplied, true);
    assert.equal(repeat.enforcementMode, 'warnings', 'repeat migration must report the saved enforcement mode accurately');
    assert.equal((await migrateContextualSecurity(db)).enforcementMode, 'warnings');
    assert.equal((await db.query(`SELECT values FROM "SecurityPolicy" WHERE id='default'`)).rows[0].values.enforcementMode, 1);
  } finally { await db.end(); }
});
test('an interrupted apply rolls back all DDL and remains safely retryable', async () => {
  try {
    const broken = { query: (sql, args) => /^INSERT INTO _prisma_migrations/.test(sql) ? Promise.reject(new Error('injected transaction failure')) : db.query(sql, args) };
    await assert.rejects(migrateContextualSecurity(broken, { apply: true }), /injected/);
    assert.equal((await migrateContextualSecurity(db)).alreadyApplied, false);
    assert.equal((await migrateContextualSecurity(db, { apply: true })).appliedNow, true);
  } finally { await db.end(); }
});
test('concurrent apply runs once and a changed checksum is refused', async () => {
  const peer = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await peer.connect();
  try {
    const results = await Promise.all([migrateContextualSecurity(db, { apply: true }), migrateContextualSecurity(peer, { apply: true })]);
    assert.equal(results.filter(result => result.appliedNow).length, 1);
    await db.query('UPDATE _prisma_migrations SET checksum=$1 WHERE migration_name=$2', ['changed', migrationName]);
    await assert.rejects(migrateContextualSecurity(db), /checksum/);
  } finally { await peer.end(); await db.end(); }
});

test('a lost COMMIT acknowledgement reports unknown and a preview discovers the committed migration', async () => {
  try {
    const uncertain = { query: async (sql, args) => {
      const result = await db.query(sql, args);
      if (sql === 'COMMIT') throw Object.assign(new Error('lost acknowledgement'), { code: 'ECONNRESET' });
      return result;
    } };
    await assert.rejects(migrateContextualSecurity(uncertain, { apply: true }), error => {
      const report = contextualMigrationFailure(error);
      assert.equal(report.stage, 'commit'); assert.equal(report.committed, null); assert.equal(report.recheckRequired, true);
      return true;
    });
    assert.equal((await migrateContextualSecurity(db)).alreadyApplied, true);
  } finally { await db.end(); }
});
