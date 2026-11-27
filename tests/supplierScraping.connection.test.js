import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { database, transaction } from '../src/services/supplierScraping/store.js';
import { isTransientConnectionError, synchronizeJobBatch } from '../src/services/supplierScraping/worker.js';

function fixture(query = async () => ({ rows: [] })) {
  const client = new EventEmitter();
  const queries = [], releases = [];
  client.query = async sql => { queries.push(sql); return query(sql); };
  client.release = error => { releases.push(error); };
  return { client, queries, releases, db: { connect: async () => client } };
}

test('an idle database disconnect is handled without exposing connection details', async t => {
  const reports = [];
  t.mock.method(console, 'error', (...args) => reports.push(args));
  const pool = database();
  t.after(() => pool.end());
  const error = Object.assign(new Error('private connection details'), { code: 'ENETUNREACH' });
  assert.doesNotThrow(() => pool.emit('error', error));
  assert.deepEqual(reports, [['Supplier database idle connection lost; reconnecting.', { code: 'ENETUNREACH' }]]);
});

test('a disconnected checked-out client cannot commit and is discarded', async () => {
  const f = fixture();
  const error = Object.assign(new Error('socket lost'), { code: 'ENETUNREACH' });
  await assert.rejects(transaction(f.db, async client => {
    client.emit('error', error);
    return 'must not commit';
  }), actual => actual === error);
  assert.deepEqual(f.queries, ['BEGIN']);
  assert.deepEqual(f.releases, [error]);
  assert.equal(f.client.listenerCount('error'), 0);
});

test('a failed rollback preserves the operation error and discards the client', async () => {
  const rollbackError = new Error('connection unavailable');
  const f = fixture(async sql => { if (sql === 'ROLLBACK') throw rollbackError; return { rows: [] }; });
  const original = Object.assign(new Error('constraint failed'), { code: '23514', constraint: 'supported_source' });
  await assert.rejects(transaction(f.db, async () => { throw original; }), actual => actual === original);
  assert.deepEqual(f.queries, ['BEGIN', 'ROLLBACK']);
  assert.deepEqual(f.releases, [rollbackError]);
  assert.equal(f.client.listenerCount('error'), 0);
});

test('successful and recoverable failed transactions release healthy clients', async () => {
  const f = fixture();
  assert.equal(await transaction(f.db, async () => 'saved'), 'saved');
  await assert.rejects(transaction(f.db, async () => { throw new Error('validation failed'); }), /validation failed/);
  assert.deepEqual(f.queries, ['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK']);
  assert.deepEqual(f.releases, [undefined, undefined]);
  assert.equal(f.client.listenerCount('error'), 0);
});

test('only transport and database connection failures qualify for automatic retry', () => {
  for (const code of ['ECONNRESET','ENETUNREACH','ETIMEDOUT','ECONNREFUSED','EPIPE','08000','08001','08003','08004','08006','08007','080P1','57P01','57P02','57P03']) {
    assert.equal(isTransientConnectionError({ code }), true, code);
  }
  for (const code of ['23514','23505','40001','40P01','57014','57P04','42501','UNKNOWN',undefined]) {
    assert.equal(isTransientConnectionError({ code }), false, String(code));
  }
  assert.equal(isTransientConnectionError({ code:'ECONNRESET', status:409 }), false);
});

test('a transport failure preserves approval and the next batch attempt can succeed', async t => {
  t.mock.method(console, 'error', () => {});
  const writes = [], calls = [];
  const db = { async query(...args) { writes.push(args); return { rows: [] }; } };
  const job = { id:'approved-job' };
  const runBatch = async (actualDb, id) => {
    assert.equal(actualDb, db); calls.push(id);
    if (calls.length === 1) throw Object.assign(new Error('connection lost after commit response'), { code:'ECONNRESET' });
    return { done:true };
  };
  assert.deepEqual(await synchronizeJobBatch(db, job, runBatch), { done:false, retry:true });
  assert.deepEqual(writes, []);
  assert.deepEqual(await synchronizeJobBatch(db, job, runBatch), { done:true });
  assert.deepEqual(calls, ['approved-job','approved-job']);
  assert.deepEqual(writes, []);
});

test('constraint and domain failures stop synchronization and preserve actionable errors', async () => {
  for (const error of [
    Object.assign(new Error('private raw database message'), { code:'23514', constraint:'supported_source' }),
    Object.assign(new Error('Price changed since review. Refresh matching.'), { status:409 }),
  ]) {
    const writes = [];
    const db = { async query(...args) { writes.push(args); return { rows: [] }; } };
    const result = await synchronizeJobBatch(db, { id:'approved-job' }, async () => { throw error; });
    assert.deepEqual(result, { done:true, failed:true });
    assert.equal(writes.length, 2);
    assert.match(writes[0][0], /"syncStatus"='FAILED'/);
    assert.equal(writes[0][1][0], 'approved-job');
    if (error.status) assert.equal(writes[0][1][1], error.message);
    else {
      assert.match(writes[0][1][1], /23514 \/ supported_source/);
      assert.doesNotMatch(writes[0][1][1], /private raw/);
    }
    assert.match(writes[1][0], /INSERT INTO "SupplierScrapeLog"/);
  }
});
