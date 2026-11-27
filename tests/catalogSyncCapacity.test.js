import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSecurityProtection } from '../src/middleware/securityProtection.js';
import { SecurityCapacityStore } from '../src/services/securityCapacity.js';
import { securityHash, SECURITY_DEFAULTS } from '../src/services/securityProtection.js';

function fixture({ values = {}, blocked = false, restricted = false, exception = false } = {}) {
  const db = {
    securityPolicy: { findUnique: async () => ({ values }) },
    securityRestriction: { findFirst: async () => restricted ? { until: new Date(Date.now() + 60_000) } : null },
    securityAccountState: { findUnique: async () => blocked ? { blockedAt: new Date() } : null },
    securityException: { findFirst: async () => exception ? {} : null },
  };
  const budgets = new SecurityCapacityStore({ redis: null, now: () => 10_000 });
  const middleware = createSecurityProtection({ db, budgets });
  async function request(path, { method = 'GET', hold = false, headers = {}, user = { id: 987654, userType: 'CUSTOMER', shopId: 'test-shop' } } = {}) {
    const req = { user, ip: '192.0.2.123', method, originalUrl: path, path: path.split('?')[0], baseUrl: '',
      route: { path: path.split('?')[0] }, query: {}, params: {}, headers: { authorization: 'Bearer catalogue-capacity-fixture', ...headers } };
    const res = new EventEmitter();
    Object.assign(res, { statusCode: 200, headers: {}, headersSent: false, writableEnded: false, admitted: false,
      set(key, value) { this.headers[key.toLowerCase()] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { if (this.writableEnded) return this; this.body = body; this.headersSent = true; this.writableEnded = true; this.emit('finish'); return this; },
    });
    await middleware(req, res, () => { res.admitted = true; if (!hold) res.json({ ok: true }); });
    return res;
  }
  return { request, budgets };
}

test('a full catalogue download cannot consume barcode, search, account or session request capacity', async () => {
  const { request, budgets } = fixture();
  for (let cursor = 0; cursor < SECURITY_DEFAULTS.catalogueRequestsPerMinute; cursor++) {
    assert.equal((await request(`/api/catalog/sync?cursor=${cursor}&projection=identity`)).statusCode, 200);
  }
  const background = await request('/api/catalog/sync?cursor=next');
  assert.equal(background.statusCode, 429, 'background work remains bounded');
  assert.ok(Number(background.headers['retry-after']) > 0);
  for (const path of ['/api/products/barcode/12345678', '/api/products/search?q=milk', '/api/shop/my-shop']) {
    assert.equal((await request(path)).statusCode, 200, path);
  }
  // All three foreground calls still count, but the 121 sync requests do not.
  assert.equal((await budgets.consume('CUSTOMER:987654', 'account-requests', { limit: 300 })).count, 4);
  assert.equal((await budgets.consume(`session:${securityHash('catalogue-capacity-fixture')}`, 'session-requests', { limit: 240 })).count, 4);
});

test('usage telemetry shares the bounded download budget and remains independent from foreground lookups', async () => {
  const { request } = fixture();
  for (let n = 0; n < 120; n++) assert.equal((await request('/api/catalog/usage', { method: 'POST' })).statusCode, 200);
  assert.equal((await request('/api/catalog/sync')).statusCode, 429);
  assert.equal((await request('/api/products/search?q=tea')).statusCode, 200);
});

test('headers, query strings, nested paths and the wrong method cannot give product requests a sync budget', async () => {
  const { request, budgets } = fixture();
  await budgets.consume('CUSTOMER:987654', 'catalogue-requests', { limit: 120, amount: 120 });
  for (const [path, method] of [
    ['/api/products/search?projection=identity&workflow=catalog-sync', 'GET'],
    ['/api/products/barcode/123?background=true', 'GET'],
    ['/api/catalog/sync/products/search', 'GET'],
    ['/api/catalog/sync', 'POST'],
    ['/api/catalog/usage', 'GET'],
  ]) {
    assert.equal((await request(path, { method, headers: { 'x-workflow': 'catalog-sync' } })).statusCode, 429, path);
  }
  assert.equal((await request('/api/catalog/sync')).statusCode, 200);
});

test('downloads preserve authentication, account restrictions, IP limits and configured request bounds', async () => {
  assert.equal((await fixture().request('/api/catalog/sync', { user: null })).statusCode, 401);
  for (const options of [{ blocked: true }, { restricted: true }]) {
    const response = await fixture(options).request('/api/catalog/sync');
    assert.equal(response.statusCode, 403);
  }
  const limited = fixture({ values: { sessionRequestsPerMinute: 20 } });
  for (let n = 0; n < 20; n++) assert.equal((await limited.request('/api/catalog/sync')).statusCode, 200);
  assert.equal((await limited.request('/api/catalog/sync')).statusCode, 429);
  assert.equal((await limited.request('/api/products/search?q=tea')).statusCode, 200);
  const ipLimited = fixture();
  await ipLimited.budgets.consume('ip:192.0.2.123', 'ip-requests', { limit: 1800, amount: 1800 });
  assert.equal((await ipLimited.request('/api/catalog/sync')).statusCode, 429);
});

test('background concurrency reserves a foreground slot and releases both leases after completion', async () => {
  const { request } = fixture({ values: { concurrentRequests: 2 } });
  const first = await request('/api/catalog/sync', { hold: true });
  assert.equal(first.admitted, true);
  assert.equal((await request('/api/catalog/sync', { hold: true })).statusCode, 429);
  assert.equal((await request('/api/products/barcode/12345678')).statusCode, 200);
  first.json({ ok: true });
  assert.equal((await request('/api/catalog/sync')).statusCode, 200);
});
