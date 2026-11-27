import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { getPrisma, resetDatabase, seedBase, startApp } from './helpers/harness.js';
import { aggregateSecurityIncident, enqueueSecurityCandidate, processSecurityCandidates, reviewSecurityIncident, acknowledgeSecurityWarning, getAccountSecurityState, unblockSecurityAccount, pruneSecurityIncidentData } from '../src/services/securityIncidents.js';
import { securityDb, pruneSecurityEvents, verifySecurityAudit } from '../src/services/securityProtection.js';
import { verifyServiceSchema } from '../src/services/serviceReadiness.js';
let db, app, seed, adminToken, ownerToken, headers;
const details = (rule = 'CONTEXTUAL_ENUMERATION') => ({ category: 'scraping', rule, reason: 'Sequential identifiers and repeated access denials', severity: 'high', riskScore: 80, verified: true,
  signals: [{ code: 'SEQUENTIAL_IDENTIFIER_ENUMERATION', weight: 30, evidence: { count: 80 } }, { code: 'REPEATED_FORBIDDEN_TARGETS', weight: 35, evidence: { count: 8 } }],
  requestCount: 80, uniqueRecords: 60, responseBytes: 100000, endpoints: ['/api/products/:id'], evidence: { password: 'must-not-store', safeCount: 80 },
});
const context = () => ({ subjectKey: `CUSTOMER:${seed.a.owner.id}`, userId: seed.a.owner.id, userType: 'CUSTOMER', username: 'Test shop owner', accountRole: 'External Customer', endpoint: '/api/products/:id', method: 'GET', sourceIp: '8.8.4.4' });
const admin = () => ({ user: { id: seed.admin.id, userType: 'ADMIN' }, headers: {}, ip: '127.0.0.1' });
const policy = async values => db.securityPolicy.upsert({ where: { id: 'default' }, create: { id: 'default', values, updatedBy: seed.admin.id }, update: { values } });
before(async () => {
  await resetDatabase(); db = await getPrisma(); seed = await seedBase(db); app = await startApp();
  adminToken = (await app.login('admin@company.test', seed.password)).token;
  ownerToken = (await app.login('alpha-owner@shop.test', seed.password)).token;
  const reauth = await app.request('POST', '/admin/security/reauth', { token: adminToken, body: { password: seed.password } });
  assert.equal(reauth.status, 200); headers = { 'X-Security-Reauth': reauth.body.reauthToken };
});
after(async () => { await app?.close(); await db?.$disconnect(); await securityDb.$disconnect(); });

test('schema readiness includes the incident, candidate and persistent account tables', async () => {
  assert.equal((await verifyServiceSchema(db)).security, 'ready');
});
test('concurrent durable candidates group into one incident and retry keys cannot inflate counts', async () => {
  await policy({ enforcementMode: 0 });
  const input = { ...details('CONCURRENT_TEST'), candidateKey: randomUUID() };
  await Promise.all(Array.from({ length: 20 }, () => enqueueSecurityCandidate(context(), input, db)));
  const { PrismaClient } = await import('@prisma/client'); const peer = new PrismaClient();
  try { await Promise.all([processSecurityCandidates({ db }), processSecurityCandidates({ db: peer })]); } finally { await peer.$disconnect(); }
  const incidents = await db.securityIncident.findMany({ where: { rule: input.rule } });
  assert.equal(incidents.length, 1); assert.equal(incidents[0].requestCount, 80);
  await enqueueSecurityCandidate(context(), input, db); await processSecurityCandidates({ db });
  assert.equal((await db.securityIncident.findUnique({ where: { id: incidents[0].id } })).requestCount, 80);
  await Promise.all(Array.from({ length: 8 }, () => aggregateSecurityIncident(context(), { ...details(input.rule), requestCount: 1 }, db)));
  assert.equal(await db.securityIncident.count({ where: { rule: input.rule } }), 1);
  assert.equal((await db.securityIncident.findUnique({ where: { id: incidents[0].id } })).requestCount, 88);
  assert.equal(await getAccountSecurityState(context().subjectKey, db), null, 'monitor mode must not warn or restrict');
});
test('incident APIs require admin authorization, mask IPs, require reauthentication to reveal, and audit the reveal', async () => {
  const incident = await aggregateSecurityIncident(context(), details('PRIVACY_TEST'), db);
  assert.equal((await app.request('GET', `/admin/security/incidents/${incident.id}`, { token: ownerToken })).status, 403);
  const detail = await app.request('GET', `/admin/security/incidents/${incident.id}`, { token: adminToken });
  assert.equal(detail.status, 200); assert.equal(detail.body.events[0].networkLabel, '8.8.*.*');
  assert.ok(!JSON.stringify(detail.body).includes('8.8.4.4')); assert.ok(!JSON.stringify(detail.body).includes('must-not-store'));
  assert.equal((await app.request('POST', `/admin/security/incidents/${incident.id}/reveal-ip`, { token: adminToken, body: { reason: 'Review network evidence' } })).status, 403);
  const reveal = await app.request('POST', `/admin/security/incidents/${incident.id}/reveal-ip`, { token: adminToken, headers, body: { reason: 'Review network evidence' } });
  assert.equal(reveal.status, 200); assert.equal(reveal.body.sourceIp, '8.8.4.4');
  assert.ok(await db.securityAdminAudit.findFirst({ where: { action: 'CLIENT_ADDRESS_VIEWED' } }));
  assert.equal((await app.request('PATCH', '/admin/security/policy', { token: adminToken, headers, body: { reason: 'Test invalid thresholds', values: { riskHighThreshold: 50 } } })).status, 400);
});
test('overview counts aggregated incidents and distinct active accounts, with real daily trends', async () => {
  for (const subjectKey of [context().subjectKey, `CUSTOMER:${seed.b.owner.id}`]) {
    await db.cacheEntry.upsert({ where: { key: `security-active:${subjectKey}` },
      create: { key: `security-active:${subjectKey}`, type: 'security-active-account', value: { subjectKey }, revision: 'test', expiresAt: new Date(Date.now() + 86400000) },
      update: { expiresAt: new Date(Date.now() + 86400000) },
    });
  }
  const response = await app.request('GET', '/admin/security/overview', { token: adminToken });
  assert.equal(response.status, 200);
  assert.equal(response.body.totalActiveUsers, 2);
  assert.equal(response.body.normalActivity, 1);
  assert.equal(response.body.suspiciousIncidents, 2, 'candidate retries and repeated requests must not inflate incident counts');
  assert.equal(response.body.automatedEnforcement, 0, 'monitor mode performs no automated enforcement');
  assert.equal(response.body.trends.reduce((sum, day) => sum + day.incidents, 0), 2);
  assert.match(response.body.trends[0].day, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(!JSON.stringify(response.body).includes('8.8.4.4'));
});
test('three distinct reviewed incidents after acknowledged warnings persistently block protected APIs; manual unblock is immediate', async () => {
  await policy({ enforcementMode: 2 });
  const target = context().subjectKey;
  const socket = await app.connectSocket(ownerToken);
  assert.equal((await socket.timeout(2000).emitWithAck('join_shop_lists', seed.a.shop.id)).success, true);
  assert.equal((await socket.timeout(2000).emitWithAck('join_chat', seed.a.shop.groupChatId)).success, true);
  const listRoom = `shop_${seed.a.shop.id}_lists`, chatRoom = `chat_${seed.a.shop.groupChatId}`;
  const first = await aggregateSecurityIncident(context(), details(), db);
  assert.equal((await getAccountSecurityState(target, db)).warningCount, 1);
  await reviewSecurityIncident(admin(), first.id, 'confirm', 'Reviewed extraction evidence', db);
  for (let i = 0; i < 5; i++) await aggregateSecurityIncident(context(), details(), db);
  assert.equal((await getAccountSecurityState(target, db)).warningCount, 1, 'HTTP bursts are one incident');
  assert.equal((await app.request('POST', `/security/warnings/${first.id}/acknowledge`, { token: ownerToken })).status, 200);
  // Move the test clock boundary in stored fixtures, without waiting 30 minutes.
  const age = async incident => {
    await db.securityIncident.update({ where: { id: incident.id }, data: { firstSeenAt: new Date(Date.now() - 3600000) } });
    await db.securityAccountState.update({ where: { subjectKey: target }, data: { acknowledgedAt: new Date(Date.now() - 1000) } });
  };
  await age(first);
  const second = await aggregateSecurityIncident(context(), details(), db);
  assert.notEqual(first.id, second.id);
  assert.equal((await getAccountSecurityState(target, db)).warningCount, 2);
  assert.equal(app.io.sockets.sockets.get(socket.id).rooms.has(listRoom), false, 'temporary catalogue limits remove existing product subscriptions');
  assert.equal(app.io.sockets.sockets.get(socket.id).rooms.has(chatRoom), true, 'unrelated chat stays available');
  assert.equal((await socket.timeout(2000).emitWithAck('join_shop_lists', seed.a.shop.id)).success, false);
  assert.equal((await app.request('GET', `/products/${seed.product.id}`, { token: ownerToken })).status, 429);
  assert.equal((await app.request('GET', '/shop/my-shop', { token: ownerToken })).status, 200);
  await reviewSecurityIncident(admin(), second.id, 'confirm', 'Reviewed repeated extraction', db);
  await acknowledgeSecurityWarning(target, second.id, db); await age(second);
  const third = await aggregateSecurityIncident(context(), details(), db);
  assert.equal((await getAccountSecurityState(target, db)).blockedAt, null, 'heuristics alone cannot make an indefinite block');
  await reviewSecurityIncident(admin(), third.id, 'confirm', 'Confirmed continued abuse after warnings', db);
  const { PrismaClient } = await import('@prisma/client'); const restarted = new PrismaClient();
  try { assert.ok((await getAccountSecurityState(target, restarted)).blockedAt); } finally { await restarted.$disconnect(); }
  const denied = await app.request('GET', `/products/${seed.product.id}`, { token: ownerToken });
  assert.equal(denied.status, 403); assert.equal(denied.body.code, 'ACCOUNT_SECURITY_BLOCKED');
  const fresh = (await app.login('alpha-owner@shop.test', seed.password)).token;
  assert.equal((await app.request('GET', `/products/${seed.product.id}`, { token: fresh })).status, 403);
  const freshSocket = await app.connectSocket(fresh);
  assert.equal((await freshSocket.timeout(2000).emitWithAck('join_shop_lists', seed.a.shop.id)).success, false, 'a new session cannot restore protected subscriptions');
  const status = await app.request('GET', '/security/status', { token: fresh });
  assert.equal(status.body.blocked, true); assert.equal(status.body.warningCount, 2);
  assert.equal((await app.request('POST', `/admin/security/accounts/${target}/unblock`, { token: ownerToken, body: {} })).status, 403);
  assert.equal((await app.request('POST', `/admin/security/accounts/${target}/unblock`, { token: adminToken, headers, body: { reason: 'Reviewed with customer; restore access', resetWarnings: false } })).status, 200);
  assert.equal((await app.request('GET', `/products/${seed.product.id}`, { token: ownerToken })).status, 200);
  assert.equal((await freshSocket.timeout(2000).emitWithAck('join_shop_lists', seed.a.shop.id)).success, true, 'manual unblock restores subscription authorization immediately');
  await aggregateSecurityIncident(context(), details(), db);
  assert.equal((await getAccountSecurityState(target, db)).blockedAt, null, 'retry of original block evidence cannot reblock after manual review');
  await unblockSecurityAccount(admin(), target, { resetWarnings: true }, db);
  await policy({ enforcementMode: 0 });
});
test('false-positive dismissal corrects warnings; acknowledgments cannot cross accounts', async () => {
  await policy({ enforcementMode: 1 });
  const incident = await aggregateSecurityIncident(context(), details('FALSE_POSITIVE_TEST'), db);
  await assert.rejects(acknowledgeSecurityWarning(`CUSTOMER:${seed.b.owner.id}`, incident.id, db), error => error.status === 404);
  await reviewSecurityIncident(admin(), incident.id, 'false_positive', 'Verified legitimate employee workflow', db);
  const state = await getAccountSecurityState(context().subjectKey, db);
  assert.equal(state.warningCount, 0); assert.equal(state.restrictedUntil, null);
  assert.equal((await db.securityIncident.findUnique({ where: { id: incident.id } })).riskScore, 0);
  await aggregateSecurityIncident(context(), details('FALSE_POSITIVE_TEST'), db);
  assert.equal((await getAccountSecurityState(context().subjectKey, db)).warningCount, 0);
  await policy({ enforcementMode: 0 });
});
test('retention removes expired telemetry, preserves active block and minimal investigation, and hides expired searches before cleanup', async () => {
  const incident = await aggregateSecurityIncident(context(), details('RETENTION_TEST'), db);
  await reviewSecurityIncident(admin(), incident.id, 'confirm', 'Reviewed incident for retention test', db);
  await reviewSecurityIncident(admin(), incident.id, 'block', 'Confirmed account restriction', db);
  const old = new Date(Date.now() - 11 * 86400000);
  await db.securityEvent.update({ where: { id: incident.id }, data: { createdAt: old } });
  await db.securityIncident.update({ where: { id: incident.id }, data: { telemetryExpiresAt: old } });
  const hidden = await app.request('GET', `/admin/security/events/${incident.id}`, { token: adminToken }); assert.equal(hidden.status, 404);
  const retained = await app.request('GET', `/admin/security/incidents/${incident.id}`, { token: adminToken });
  assert.equal(retained.body.incident.telemetryExpired, true); assert.deepEqual(retained.body.incident.evidence, {});
  await pruneSecurityEvents(db); await pruneSecurityIncidentData(db); await pruneSecurityIncidentData(db);
  assert.equal(await db.securityEvent.findUnique({ where: { id: incident.id } }), null);
  assert.ok((await getAccountSecurityState(context().subjectKey, db)).blockedAt);
  assert.deepEqual((await db.securityIncident.findUnique({ where: { id: incident.id } })).signals, []);
  assert.equal((await app.request('GET', `/products/${seed.product.id}`, { token: ownerToken })).status, 403);
  await unblockSecurityAccount(admin(), context().subjectKey, { resetWarnings: true }, db);
  assert.equal((await verifySecurityAudit(db)).valid, true);
});
test('a durable candidate survives worker restart and a failed transaction remains retryable', async () => {
  const input = { ...details('RETRY_TEST'), candidateKey: randomUUID() };
  const candidate = await enqueueSecurityCandidate(context(), input, db);
  const broken = new Proxy(db, { get(target, key) { if (key === '$transaction') return fn => target.$transaction(tx => fn(new Proxy(tx, { get(t, k) { if (k === 'securityIncident') return { ...t[k], upsert: async () => { throw Object.assign(new Error('transient'), { code: 'TEST_TRANSIENT' }); } }; return t[k]; } }))); return target[key]; } });
  await assert.rejects(processSecurityCandidates({ db: broken }));
  const pending = await db.securityCandidate.findUnique({ where: { id: candidate.id } });
  assert.equal(pending.processedAt, null); assert.equal(pending.lastError, 'TEST_TRANSIENT');
  await db.securityCandidate.update({ where: { id: candidate.id }, data: { nextAttemptAt: new Date() } });
  const { PrismaClient } = await import('@prisma/client'); const restarted = new PrismaClient();
  try { await processSecurityCandidates({ db: restarted }); } finally { await restarted.$disconnect(); }
  assert.equal(await db.securityIncident.count({ where: { rule: input.rule } }), 1);
  assert.deepEqual((await db.securityCandidate.findUnique({ where: { id: candidate.id } })).context, {});
});
test('the SQL migration installs bounded risk, indexes and additive tables while retaining manual restrictions', async () => {
  const { default: pg } = await import('pg'); const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = `contextual_test_${randomUUID().replaceAll('-', '')}`;
  await client.connect();
  try {
    await client.query('BEGIN'); await client.query(`CREATE SCHEMA "${schema}"`); await client.query(`SET LOCAL search_path TO "${schema}"`);
    await client.query(await fs.readFile(new URL('../prisma/migrations/20261027130000_central_security_protection/migration.sql', import.meta.url), 'utf8'));
    await client.query('CREATE TABLE "CacheEntry" (type TEXT, "expiresAt" TIMESTAMP(3))');
    await client.query(`INSERT INTO "SecurityRestriction" (id,"subjectKey",scope,until,reason,source) VALUES ('manual','CUSTOMER:1','catalogue',now() + interval '1 day','review','manual'),('auto','CUSTOMER:2','catalogue',now() + interval '1 day','volume','automatic')`);
    await client.query(await fs.readFile(new URL('../prisma/migrations/20261115120000_contextual_security_center/migration.sql', import.meta.url), 'utf8'));
    const rows = (await client.query('SELECT id,"liftedAt" FROM "SecurityRestriction" ORDER BY id')).rows;
    assert.ok(rows[0].liftedAt); assert.equal(rows[1].liftedAt, null);
    assert.equal((await client.query('SELECT COUNT(*)::int n FROM "SecurityIncident"')).rows[0].n, 0);
  } finally { await client.query('ROLLBACK'); await client.end(); }
});
