import test from 'node:test';
import assert from 'node:assert/strict';
import { validateListOperation, dispatchListOperation, applyListOperation } from '../src/services/listSync.js';
import { listDatabase, withListTransaction } from '../src/services/listTransaction.js';

test('sync rejects arbitrary routes, unstable IDs and toggle replay without an explicit intended state', () => {
  assert.throws(() => validateListOperation({ operationId: 'short', kind: 'create', input: {} }));
  assert.throws(() => validateListOperation({ operationId: 'stable-operation-01', kind: '/admin/delete', input: {} }));
  assert.throws(() => validateListOperation({ operationId: 'stable-operation-01', kind: 'toggle-purchased', input: { listProductId: 'item' } }));
  assert.equal(validateListOperation({ operationId: 'stable-operation-01', kind: 'toggle-purchased', input: { listProductId: 'item', isPurchased: true } }).kind, 'toggle-purchased');
});

test('existing route middleware receives original method and scope before replay handler', async () => {
  const observed = [];
  const routers = { lists: { stack: [{ route: { path: '/togglePurchased', methods: { put: true }, stack: [
    { handle: (req, _res, next) => { observed.push([req.method, req.user.shopId]); next(); } },
    { handle: (req, res) => res.json({ id: req.body.listProductId, value: req.body.isPurchased }) },
  ] } }] } };
  const response = await dispatchListOperation(routers, { user: { shopId: 'verified' } }, { kind: 'toggle-purchased', input: { listProductId: 'item', isPurchased: true } }, null);
  assert.deepEqual(observed, [['PUT', 'verified']]); assert.deepEqual(response, { id: 'item', value: true });
});

test('request-scoped transaction proxy reuses nested transactions and never leaks across concurrent requests', async () => {
  const base = { list: { name: 'base' }, $transaction: () => 'base-transaction' };
  const proxy = listDatabase(base); const a = { list: { name: 'a' } }; const b = { list: { name: 'b' } };
  const values = await Promise.all([a, b].map(tx => withListTransaction(tx, async () => {
    await Promise.resolve(); return [proxy.list.name, await proxy.$transaction(inner => inner.list.name)];
  })));
  assert.deepEqual(values, [['a','a'],['b','b']]); assert.equal(proxy.list.name, 'base');
});

test('receipt retries return the committed result, reject ID reuse, and broadcast only once after commit', async () => {
  let receipt; let writes = 0; const emitted = [];
  const tx = {
    $queryRaw: async (strings) => strings.join('').includes('SELECT "fingerprint"') ? receipt ? [receipt] : [] : [],
    $executeRaw: async (_strings, _principal, _id, fingerprint, result) => { receipt = { fingerprint, result: JSON.parse(result) }; },
  };
  const db = { $transaction: async work => { const result = await work(tx); emitted.push('commit'); return result; } };
  const request = { user: { id: 1, userType: 'CUSTOMER', shopId: 'a' }, io: { to: () => ({ emit: () => emitted.push('event') }) } };
  const input = { operationId: 'stable-operation-01', kind: 'create', input: { name: 'Restock', localId: 'local-list' } };
  const execute = async (_req, _op, io) => { writes++; io.to('shop_a_lists').emit('list_created', {}); return { data: { id: 'server-list' }, affectedListIds: ['server-list'] }; };
  const result = await applyListOperation(db, request, input, execute);
  const repeat = await applyListOperation(db, request, input, execute);
  assert.equal(writes, 1); assert.deepEqual(result, repeat); assert.deepEqual(result.mappings, { 'local-list': 'server-list' });
  assert.deepEqual(emitted, ['commit','event','commit']);
  assert.equal(Object.hasOwn(receipt.result, 'snapshots'), false);
  await assert.rejects(applyListOperation(db, request, { ...input, input: { name: 'changed' } }, execute), error => error.status === 409);
});
