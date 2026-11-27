import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectMigrationDatabase, contextualMigrationFailure } from '../scripts/migrateContextualSecurity.js';

test('transient connection failures retry new clients before any transaction begins', async () => {
  const created = [], reports = [];
  const connected = await connectMigrationDatabase({ connectionString: 'private-url', pause: async () => {}, report: item => reports.push(item), createClient: config => {
    assert.equal(config.connectionString, 'private-url'); assert.equal(config.connectionTimeoutMillis, 30000);
    const index = created.length;
    const client = { on() {}, closed: false, connect: async () => { if (index < 2) throw Object.assign(new Error('private-url'), { code: 'ETIMEDOUT' }); }, end: async () => { client.closed = true; } };
    created.push(client); return client;
  } });
  assert.equal(connected, created[2]);
  assert.deepEqual(created.map(client => client.closed), [true, true, false]);
  assert.equal(reports.length, 2); assert.ok(!JSON.stringify(reports).includes('private-url'));
});

test('exhausted connection attempts report no SQL executed without leaking driver messages', async () => {
  let attempts = 0;
  await assert.rejects(connectMigrationDatabase({ pause: async () => {}, createClient: () => ({ on() {}, connect: async () => { attempts++; throw Object.assign(new Error('secret connection details'), { code: 'ETIMEDOUT' }); }, end: async () => {} }) }), error => {
    const report = contextualMigrationFailure(error);
    assert.equal(attempts, 3); assert.equal(report.stage, 'connect'); assert.equal(report.committed, false);
    assert.match(report.action, /No migration SQL ran/); assert.ok(!JSON.stringify(report).includes('secret'));
    return true;
  });
});

test('credential failures do not retry or reveal credentials', async () => {
  let attempts = 0;
  await assert.rejects(connectMigrationDatabase({ createClient: () => ({ on() {}, connect: async () => { attempts++; throw Object.assign(new Error('private username'), { code: '28P01' }); }, end: async () => {} }) }), error => {
    assert.equal(attempts, 1); assert.equal(contextualMigrationFailure(error).code, '28P01'); return true;
  });
});

test('a lost commit acknowledgement requires a read-only recheck', () => {
  const report = contextualMigrationFailure({ code: 'ECONNRESET', migrationStage: 'commit', migrationCommitStatus: 'unknown' });
  assert.equal(report.committed, null); assert.equal(report.recheckRequired, true);
  assert.match(report.action, /inspect the ledger before retrying/);
});
