import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SecurityObservationStore, securityWorkflow, verifiedAccountRole } from '../src/services/securityDetection.js';
import { SecurityCapacityStore } from '../src/services/securityCapacity.js';
import { createSecurityAnalysisWorker } from '../src/services/securityAnalysisWorker.js';

const context = { subjectKey: 'EMPLOYEE:1', accountRole: 'Employee', endpoint: '/api/products/:id', sessionHash: 'session-one' };
function simulate(make, count = 500, delay = 100) {
  let at = 1000000000;
  const store = new SecurityObservationStore({ now: () => at });
  const candidates = [];
  for (let i = 0; i < count; i++) { at += delay; const event = store.observe(context, { status: 200, workflow: 'catalogue-search', ...make(i) }); if (event) candidates.push(event); }
  return { candidates, store };
}
test('bulk lists, concurrent pagination, background sync and search-as-you-type never become threats from volume', () => {
  for (const workflow of ['catalogue-search', 'catalogue-workflow', 'authorized-bulk-selection', 'application-workflow']) {
    const { candidates } = simulate(i => ({ workflow, products: Array.from({ length: 2000 }, (_, n) => `p${i * 2000 + n}`), bytes: 500000 }), 150);
    assert.equal(candidates.length, 0, workflow);
  }
});
test('ordinary barcode scanning, retries, comparison refreshes and network changes do not build reputation', () => {
  for (const workflow of ['barcode-lookup', 'product-lookup', 'price-comparison']) {
    const { candidates } = simulate(i => ({ workflow, identifier: `${(i * 7919) % 100000000}`, status: i % 5 === 0 ? 404 : 200 }), 150, 1500);
    assert.equal(candidates.length, 0, workflow);
  }
  assert.equal(simulate(() => ({ workflow: 'barcode-lookup', identifier: '5000123456789', status: 404 }), 300).candidates.length, 0);
});
test('systematic fast enumeration with misses has explainable bounded multi-signal evidence', () => {
  const { candidates } = simulate(i => ({ workflow: 'barcode-lookup', identifier: String(5000000000000 + i), status: 404 }), 900);
  assert.ok(candidates.length >= 1 && candidates.length <= 2);
  const incident = candidates[0];
  assert.equal(incident.category, 'scraping'); assert.equal(incident.verified, true);
  assert.ok(incident.riskScore >= 50 && incident.riskScore <= 100);
  assert.ok(incident.signals.some(s => s.code === 'SEQUENTIAL_IDENTIFIER_ENUMERATION'));
  assert.ok(incident.signals.every(s => s.weight > 0 && s.evidence));
  assert.ok(!JSON.stringify(incident).includes('5000000000000'));
});
test('repeated forbidden targets, route probing, invalid pagination and credential abuse are observed', () => {
  for (const make of [
    i => ({ status: 403, targetHash: `target-${i}` }),
    i => ({ status: 404, unknownRoute: true, targetHash: `path-${i}` }),
    () => ({ status: 400, invalidPagination: true }),
    () => ({ status: 401, workflow: 'authentication', authenticationFailure: true }),
  ]) assert.ok(simulate(make, 45).candidates.length > 0);
  assert.equal(simulate(i => ({ status: 403, expectedDenial: true, targetHash: `target-${i}` }), 100).candidates.length, 0);
});
test('verified roles derive from server identity and browser headers never authorize a workflow', () => {
  assert.equal(verifiedAccountRole({ userType: 'EMPLOYEE', company: { role: 'MANAGER' } }), 'Company Admin');
  assert.equal(verifiedAccountRole({ userType: 'EMPLOYEE' }), 'Employee');
  assert.equal(verifiedAccountRole(null), 'Anonymous Visitor');
  assert.equal(securityWorkflow({ originalUrl: '/api/products/barcode/123', headers: { 'x-workflow': 'trusted-bulk' } }), 'barcode-lookup');
});
test('office users do not share an account observation window and stale behavior decays', () => {
  let at = 1000000000;
  const store = new SecurityObservationStore({ now: () => at });
  for (let i = 0; i < 25; i++) assert.equal(store.observe({ ...context, subjectKey: `CUSTOMER:${i}`, ipHash: 'office' }, { status: 401, authenticationFailure: true }), null);
  for (let i = 0; i < 9; i++) store.observe(context, { status: 401, authenticationFailure: true });
  at += 301000;
  assert.equal(store.observe(context, { status: 401, authenticationFailure: true }), null);
});
test('capacity limits serialize concurrent admissions, expire and never create security records', async () => {
  let at = 1000000000;
  const store = new SecurityCapacityStore({ now: () => at, redis: null });
  const results = await Promise.all(Array.from({ length: 20 }, () => store.consume('account', 'rate', { limit: 10 })));
  assert.equal(results.filter(r => r.allowed).length, 10);
  const leases = await Promise.all(Array.from({ length: 8 }, () => store.lease('account', 2, 30)));
  assert.equal(leases.filter(Boolean).length, 2);
  await leases.find(Boolean)(); assert.ok(await store.lease('account', 2, 30));
  at += 61000; assert.equal((await store.consume('account', 'rate', { limit: 10 })).allowed, true);
});
test('worker retains failed candidates, retries the same key and writes only coarse account activity', async () => {
  let offline = true, writes = 0;
  const queued = [], logs = [], db = { cacheEntry: { upsert: async () => { writes++; } } };
  const worker = createSecurityAnalysisWorker({ log: (...args) => logs.push(args), dependencies: async () => ({
    db, enqueueSecurityCandidate: async (_context, details) => { queued.push(details.candidateKey); if (offline) throw new Error('offline'); }, processSecurityCandidates: async () => ({ processed: 1 }),
  }) });
  await worker.queue(context, { rule: 'TEST', candidateKey: 'stable-key' });
  assert.equal(worker.health().pendingCandidates, 1); assert.equal(logs.length, 1);
  offline = false; await worker.run();
  assert.equal(worker.health().pendingCandidates, 0); assert.deepEqual(queued, ['stable-key', 'stable-key']);
  for (let i = 0; i < 100; i++) worker.observe(context, { status: 200, workflow: 'catalogue-search' }, {});
  await worker.run(); assert.equal(writes, 1);
  worker.observe(context, { status: 200, workflow: 'catalogue-search' }, {}); await worker.run(); assert.equal(writes, 1);
});
