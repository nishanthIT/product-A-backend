import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseSyncArgs, runPriceSync, SUPPLIER_KEYS, formatSyncSummary } from '../scripts/lib/priceSyncRunner.js';

const codes = ['9322214007806', '5010511482313'];
const product = { unitPrice: '5.33', tiers: [{ quantity: 6, price: '31.99' }] };
async function fixture(t, args = []) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paymi-price-sync-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls = [], writes = [];
  const store = {
    initialize: async ({ suppliers }) => ({ identity: 'test-database', shops: Object.fromEntries(suppliers.map(s => [s, { id: s, name: s }])) }),
    async *iterateBarcodes() { for (const [i, barcode] of codes.entries()) yield { status: 'valid', productId: `p${i}`, barcode }; },
    async syncProduct(input) {
      writes.push(input);
      return { status: input.supplier === 'dhamecha' ? 'updated' : 'created', counts: {
        associationsCreated: input.supplier === 'dhamecha' ? 0 : 1,
        unitPricesUpdated: input.supplier === 'dhamecha' ? 1 : 0,
        quantityPricesUpdated: input.supplier === 'dhamecha' ? 1 : 0,
        quantityPricesCreated: input.supplier === 'dhamecha' ? 0 : 1,
        priceChanges: input.supplier === 'dhamecha' ? 2 : 0,
        historyEntries: input.supplier === 'dhamecha' ? 2 : 0,
      } };
    },
  };
  const client = {
    config: { baseUrl: 'https://example.test/api', branches: { dhamecha: '2', parfetts: '2' } },
    async fetchProduct(input) { await this.onRequest?.({ supplier: input.supplier }); calls.push(input); return { status: 'found', product }; },
  };
  return { options: { ...parseSyncArgs(args, {}), stateDir: directory }, store, client, log: () => {}, calls, writes, directory };
}

test('command variants select all suppliers automatically and reject ambiguous arguments', () => {
  assert.deepEqual(parseSyncArgs(['--all'], {}).suppliers, SUPPLIER_KEYS);
  assert.equal(parseSyncArgs([], {}).all, true);
  assert.deepEqual(parseSyncArgs(['--all', '--supplier=united'], {}).suppliers, ['united']);
  assert.equal(parseSyncArgs(['--barcode', codes[0]], {}).barcode, codes[0]);
  assert.equal(parseSyncArgs(['--supplier=dhamecha', '--branch=2'], {}).branch, '2');
  for (const args of [['--all', `--barcode=${codes[0]}`], ['--barcode=bad'], ['--branch=2'], ['--supplier=unknown'], ['--concurrency=0'], ['--all=false'], ['--all', '--all'], ['--supplier']]) {
    assert.throws(() => parseSyncArgs(args, {}));
  }
});

test('all database barcodes reach all five suppliers and summary distinguishes updates, additions, and quantity prices', async t => {
  const f = await fixture(t, ['--all', '--batch-size=1', '--concurrency=2']);
  const report = await runPriceSync(f);
  assert.equal(report.status, 'completed');
  assert.equal(f.calls.length, 10);
  assert.equal(f.writes.length, 10);
  for (const code of codes) assert.deepEqual(f.calls.filter(c => c.barcode === code).map(c => c.supplier).sort(), [...SUPPLIER_KEYS].sort());
  assert.equal(report.totals.fetched, 10);
  assert.equal(report.totals.updated, 2);
  assert.equal(report.totals.associationsCreated, 8);
  assert.equal(report.totals.quantityPricesUpdated, 2);
  assert.equal(report.totals.quantityPricesCreated, 8);
  assert.equal(report.apiRequests, 10);
  assert.equal(report.barcodesProcessed, 2);
  assert.match(formatSyncSummary(report), /Quantity pricing: updated 2, added 8/);
  const saved = JSON.parse(await fs.readFile(path.join(report.directory, 'summary.json'), 'utf8'));
  assert.deepEqual(saved, report);
});

test('dry-run forwards read-only mode to every product and reports unchanged prices separately', async t => {
  const f = await fixture(t, ['--all', '--dry-run', '--supplier=united']);
  f.store.syncProduct = async input => {
    assert.equal(input.dryRun, true);
    return { status: 'unchanged', counts: { unitPricesUnchanged: 1, quantityPricesUnchanged: 2 } };
  };
  const result = await runPriceSync(f);
  assert.equal(result.totals.unchanged, 2);
  assert.equal(result.totals.quantityPricesUnchanged, 4);
  assert.equal(result.totals.updated, 0);
  assert.match(formatSyncSummary(result), /No database writes/);
});

test('interrupted runs resume only unfinished barcode–supplier pairs', async t => {
  const f = await fixture(t, ['--all', '--concurrency=1']);
  const controller = new AbortController();
  const write = f.store.syncProduct.bind(f.store);
  f.store.syncProduct = async input => { const result = await write(input); if (f.writes.length === 2) controller.abort(); return result; };
  const first = await runPriceSync({ ...f, signal: controller.signal });
  assert.equal(first.status, 'interrupted');
  assert.equal(first.totals.processed, 2);
  const resumed = await runPriceSync({ ...f, options: { ...f.options, resume: true } });
  assert.equal(resumed.status, 'completed');
  assert.equal(f.calls.length, 10);
  assert.equal(new Set(f.calls.map(c => `${c.barcode}:${c.supplier}`)).size, 10);
  assert.equal(resumed.totals.fetched, 10);
});

test('one supplier failure does not stop others and resume retries failures without recounting successes', async t => {
  const f = await fixture(t, ['--all', '--concurrency=1']);
  let failing = true;
  const fetch = f.client.fetchProduct.bind(f.client);
  f.client.fetchProduct = async input => {
    const result = await fetch(input);
    if (failing && input.supplier === 'united') throw Object.assign(new Error('never log raw API error'), { code: 'API_TIMEOUT' });
    return result;
  };
  const first = await runPriceSync(f);
  assert.equal(first.status, 'completed_with_failures');
  assert.equal(first.totals.failures, 2);
  assert.equal(first.totals.fetched, 8);
  failing = false;
  const result = await runPriceSync({ ...f, options: { ...f.options, resume: true } });
  assert.equal(f.calls.length, 12);
  assert.equal(result.totals.processed, 10);
  assert.equal(result.totals.failures, 0);
  assert.equal(result.totals.fetched, 10);
  assert.equal(result.apiRequests, 12);
});

test('shared auth failure pauses all pending checks and remains resumable', async t => {
  const f = await fixture(t, ['--all', '--concurrency=1']);
  const fetch = f.client.fetchProduct.bind(f.client);
  let authFailed = true;
  f.client.fetchProduct = async input => {
    const result = await fetch(input);
    if (authFailed && input.supplier === 'booker') throw Object.assign(new Error('private credentials'), { code: 'AUTH_REQUIRED' });
    return result;
  };
  const first = await runPriceSync(f);
  assert.equal(first.status, 'paused_auth');
  assert.equal(first.totals.authBlocked, 1);
  assert.equal(first.totals.processed, 4);
  assert.equal(first.remainingSupplierChecks, 7);
  assert.equal(f.calls.filter(call => call.supplier === 'booker').length, 1);
  assert.equal(first.totals.fetched, 3);
  authFailed = false;
  const final = await runPriceSync({ ...f, options: { ...f.options, resume: true } });
  assert.equal(final.totals.authBlocked, 0);
  assert.equal(final.status, 'completed');
  assert.ok(!(await fs.readFile(path.join(final.directory, 'events.jsonl'), 'utf8')).includes('private credentials'));
});

test('invalid/ambiguous catalogue rows are skipped and API no-result never calls storage', async t => {
  const f = await fixture(t, ['--all']);
  f.store.iterateBarcodes = async function* () {
    yield { status: 'valid', productId: 'p', barcode: codes[0] };
    yield { status: 'invalid', barcode: '123' };
    yield { status: 'ambiguous', barcode: codes[1], rowCount: 2, duplicateCount: 1 };
  };
  f.client.fetchProduct = async function(input) { await this.onRequest({ supplier: input.supplier }); return { status: 'not_found' }; };
  const report = await runPriceSync(f);
  assert.equal(report.catalogue.rowsScanned, 4);
  assert.equal(report.catalogue.validUniqueBarcodes, 1);
  assert.equal(report.catalogue.invalidBarcodes, 1);
  assert.equal(report.catalogue.ambiguousBarcodes, 1);
  assert.equal(report.catalogue.duplicateBarcodes, 1);
  assert.equal(report.totals.notFound, 5);
  assert.equal(f.writes.length, 0);
});

test('resume repairs a torn journal tail but rejects a changed catalogue manifest', async t => {
  const f = await fixture(t, ['--all']);
  const report = await runPriceSync(f);
  await fs.appendFile(path.join(report.directory, 'events.jsonl'), '{"type":"outco');
  const resumed = await runPriceSync({ ...f, options: { ...f.options, resume: true } });
  assert.equal(resumed.apiRequests, 10);
  assert.equal(f.calls.length, 10);
  await fs.appendFile(path.join(report.directory, 'barcodes.jsonl'), '\n');
  await assert.rejects(runPriceSync({ ...f, options: { ...f.options, resume: true } }), error => error.code === 'INVALID_CHECKPOINT');
});

test('resume refuses a different mode, branch, or database', async t => {
  const f = await fixture(t, ['--all']);
  await runPriceSync(f);
  await assert.rejects(runPriceSync({ ...f, options: { ...f.options, dryRun: true, resume: true } }), error => error.code === 'NO_CHECKPOINT');
  const initialize = f.store.initialize;
  f.store.initialize = async input => ({ ...await initialize(input), identity: 'different-database' });
  await assert.rejects(runPriceSync({ ...f, options: { ...f.options, resume: true } }), error => error.code === 'NO_CHECKPOINT');
});

test('completed results are durable before receipts are cleaned and dry-run never cleans receipts', async t => {
  const f=await fixture(t,['--all']);let cleaned=0;
  f.store.completeRun=async({runId,suppliers})=>{
    const saved=JSON.parse(await fs.readFile(path.join(f.directory,runId,'summary.json'),'utf8'));
    assert.equal(saved.status,'completed');assert.equal(saved.totals.processed,10);
    assert.deepEqual(suppliers,SUPPLIER_KEYS);cleaned++;
  };
  await runPriceSync(f);assert.equal(cleaned,1);
  await runPriceSync({...f,options:{...f.options,dryRun:true}});assert.equal(cleaned,1);
});

test('resume refuses an active process lock without making requests', async t => {
  const f=await fixture(t,['--all']);const report=await runPriceSync(f);
  await fs.writeFile(path.join(report.directory,'run.lock'),JSON.stringify({pid:process.pid,host:os.hostname(),token:'active'}));
  await assert.rejects(runPriceSync({...f,options:{...f.options,resume:true}}),{code:'RUN_LOCKED'});
  assert.equal(f.calls.length,10);
});

test('legacy blocked outcomes resume as pending without thousands of fabricated failures', async t => {
  const f = await fixture(t, ['--all', '--concurrency=1']);
  const controller = new AbortController();
  const fetch = f.client.fetchProduct.bind(f.client);
  f.client.fetchProduct = async input => { const result = await fetch(input); controller.abort(); return result; };
  const first = await runPriceSync({ ...f, signal: controller.signal });
  const journal = path.join(first.directory, 'events.jsonl');
  await fs.appendFile(journal, Array.from({ length: 9 }, (_, i) => JSON.stringify({
    type: 'outcome', task: i + 1, supplier: SUPPLIER_KEYS[(i + 1) % 5], status: 'auth_required', reason: 'SUPPLIER_AUTH_REQUIRED',
  }) + '\n').join(''));
  const aborted = new AbortController(); aborted.abort();
  const replay = await runPriceSync({ ...f, signal: aborted.signal, options: { ...f.options, resume: true } });
  assert.equal(replay.legacyDeferredEvents, 9);
  assert.equal(replay.totals.failures, 0);
  assert.equal(replay.totals.processed, 1);
  assert.equal(replay.failedTaskAttempts, 0);
  assert.equal(replay.remainingSupplierChecks, 9);
  f.client.fetchProduct = fetch;
  const resumed = await runPriceSync({ ...f, options: { ...f.options, resume: true } });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.totals.fetched, 10);
  assert.equal(resumed.apiRequests, 10);
  // Replaying the now-completed journal must remain idempotent.
  const final = await runPriceSync({ ...f, options: { ...f.options, resume: true } });
  assert.equal(final.totals.fetched, 10);
  assert.equal(f.calls.length, 10);
});

test('rate and access pauses leave all unscheduled pairs pending and log safe reasons', async t => {
  for (const code of ['RATE_LIMITED', 'ACCESS_BLOCKED']) {
    const f = await fixture(t, ['--all', '--concurrency=1']);
    const logs = []; f.log = value => logs.push(value);
    f.client.fetchProduct = async function(input) {
      await this.onRequest({ supplier: input.supplier });
      throw Object.assign(new Error('private server text'), { code, httpStatus: code === 'RATE_LIMITED' ? 429 : 403, retryAt: '2026-11-19T00:00:00Z' });
    };
    const report = await runPriceSync(f);
    assert.equal(report.status, code === 'RATE_LIMITED' ? 'paused_rate_limit' : 'paused_access');
    assert.equal(report.totals.processed, 1);
    assert.equal(report.totals.failures, 1);
    assert.equal(report.remainingSupplierChecks, 10);
    assert.equal(report.apiRequests, 1);
    assert.ok(!logs.join('\n').includes('private server text'));
    assert.match(logs.join('\n'), /not found 0/);
    assert.equal((await fs.readFile(path.join(report.directory, 'events.jsonl'), 'utf8')).trim().split('\n').length, 2);
  }
});

test('cooldown journal is durable and restored before pending work resumes', async t => {
  const f = await fixture(t, ['--all', '--concurrency=1']);
  const controller = new AbortController();
  const throttle = { supplier: 'dhamecha', reason: 'RATE_LIMITED', retryAt: '2026-11-19T00:00:00.000Z', intervalMs: 2000 };
  f.client.fetchProduct = async function() {
    await this.onThrottle(throttle); controller.abort(); throw new Error('aborted');
  };
  const first = await runPriceSync({ ...f, signal: controller.signal });
  assert.equal(first.totals.processed, 0);
  assert.equal(first.throttle.retryAt, throttle.retryAt);
  let restored;
  f.client.restoreThrottle = state => { restored = state; };
  f.client.fetchProduct = async () => { assert.equal(restored.retryAt, throttle.retryAt); return { status: 'not_found' }; };
  const report = await runPriceSync({ ...f, options: { ...f.options, resume: true } });
  assert.equal(report.status, 'completed');
  assert.equal(report.totals.notFound, 10);
});
