import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createShopControlClient, explicitPackQuantity, normalizeShopControlResponse, penceToPounds, SHOPCONTROL_SUPPLIERS } from '../scripts/lib/shopControlClient.js';

const barcode = '9322214007806';
const row = (overrides = {}) => ({ barcode, name: 'Yellow Tail Cabernet Sauvignon', brand: 'Yellow Tail', sku: 'SUP-1',
  pack: '6 x 750ml', units_per_case: 6, cost_pence: 3199, unit_cost_pence: 533, rsp_pence: 799, ...overrides });
const response = (payload, status = 200, headers = {}) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
const normalize = (payload, supplier = 'united') => normalizeShopControlResponse(payload, { barcode, supplier, observedAt: '2026-11-18T10:00:00.000Z' });
const env = { SHOPCONTROL_COOKIE: 'session=private', PRICE_SYNC_REQUEST_INTERVAL_MS: '0', PRICE_SYNC_RETRIES: '0' };

test('documented pence fields become purchase prices without substituting RSP', () => {
  const result = normalize({ ok: true, products: [row()] });
  assert.equal(result.status, 'found');
  assert.equal(result.product.unitPrice, '5.33');
  assert.equal(result.product.casePrice, '31.99');
  assert.equal(result.product.rsp, '7.99');
  assert.deepEqual(result.product.quantityPrices, [{ quantity: 6, price: '31.99', unitPrice: '5.33' }]);
  assert.equal(result.product.barcode, '09322214007806');
  assert.equal(penceToPounds('1'), '0.01');
  assert.equal(penceToPounds('00533'), '5.33');
  assert.equal(penceToPounds(0), null);
  assert.equal(penceToPounds(-1), null);
  assert.equal(penceToPounds('533.5'), null);
  assert.equal(penceToPounds(10000000000), null);
});

test('all five suppliers use one validated normalization and branch defaults', async () => {
  const seen = [];
  const client = createShopControlClient({ env, fetchImpl: async (url, options) => {
    seen.push({ url: new URL(url), options });
    return response({ ok: true, products: [row({ supplier: new URL(url).searchParams.get('supplier') })] });
  } });
  let attempts = 0;
  client.onRequest = async () => { attempts++; };
  for (const supplier of SHOPCONTROL_SUPPLIERS) assert.equal((await client.fetchProduct({ supplier, barcode })).status, 'found');
  assert.equal(attempts, 5);
  assert.deepEqual(seen.map(item => item.url.searchParams.get('supplier')), SHOPCONTROL_SUPPLIERS);
  assert.deepEqual(seen.map(item => item.url.searchParams.get('branch')), ['2', null, null, null, '2']);
  for (const item of seen) {
    assert.equal(item.options.redirect, 'manual');
    assert.equal(item.options.headers.Cookie, env.SHOPCONTROL_COOKIE);
    assert.equal(item.url.searchParams.get('q'), barcode);
    assert.equal(item.url.searchParams.get('a'), 'pricebook');
  }
  assert.ok(!JSON.stringify(client.config).includes('private'));
});

test('explicit Booker pack mismatch is quarantined without inventing a case tier', () => {
  const result = normalize([row({ pack: '6', units_per_case: 1, cost_pence: 3395, unit_cost_pence: 3395 })], 'booker');
  assert.equal(result.status, 'invalid');
  assert.deepEqual(result.reasons, ['CONFLICTING_PACK_QUANTITY']);
  assert.equal(result.product, undefined);
});

test('rejects inconsistent case totals, missing unit costs, invalid currency and cross supplier records', () => {
  for (const invalid of [row({ unit_cost_pence: 300 }), row({ unit_cost_pence: null }), row({ units_per_case: 0 }), row({ supplier: 'booker' }), row({ currency: 'USD' }), row({ name: '' }), row({ sku: null })]) {
    assert.equal(normalize([invalid]).status, 'invalid');
  }
  assert.equal(normalize([row({ rsp_pence: 9999, cost_pence: null })]).status, 'invalid');
  assert.deepEqual(normalize([row({ pack: '6 x 2 x 750ml' })]).reasons, ['AMBIGUOUS_PACK_DESCRIPTION']);
});

test('blank optional branch settings retain default depots without inventing others', () => {
  const client = createShopControlClient({ env: { ...env, SHOPCONTROL_UNITED_BRANCH: '', SHOPCONTROL_DHAMECHA_BRANCH: '' } });
  assert.equal(client.config.branches.united, null);
  assert.equal(client.config.branches.dhamecha, '2');
});

test('barcode matching uses canonical checksummed strings, not product names or numeric IDs', () => {
  assert.equal(normalize([row({ barcode: '09322214007806' })]).status, 'found');
  assert.equal(normalize([row({ barcode: '9322214007807' })]).status, 'invalid');
  assert.equal(normalize([row({ barcode: Number(barcode) })]).status, 'invalid');
  assert.equal(normalize([]).status, 'not_found');
  assert.equal(normalize({ products: [] }).status, 'not_found');
  assert.throws(() => normalize({ ok: true, unexpected: [] }), { code: 'INVALID_RESPONSE' });
  assert.throws(() => normalize({ products: [null] }), { code: 'INVALID_RESPONSE' });
});

test('multiple explicit quantities are retained, duplicate rows coalesce, conflicting prices reject', () => {
  const six = row(), twelve = row({ pack: '12', units_per_case: 12, cost_pence: 6200, unit_cost_pence: 517 });
  const result = normalize([twelve, six, six]);
  assert.equal(result.product.unitPrice, '5.33');
  assert.deepEqual(result.product.quantityPrices, [
    { quantity: 6, price: '31.99', unitPrice: '5.33' }, { quantity: 12, price: '62.00', unitPrice: '5.17' },
  ]);
  assert.equal(normalize([six, row({ cost_pence: 3200 })]).status, 'invalid');
  assert.equal(normalize([row({ pack: '1', units_per_case: 1, cost_pence: 533 })]).product.quantityPrices.length, 0);
});

test('known stock and supplier metadata are retained without guessing unknown stock', () => {
  const result = normalize([row({ promotion: { name: 'Offer' }, was_pence: 3499, in_stock: false, image_url: 'https://example.test/product.png' })]);
  assert.equal(result.product.outOfStock, true);
  assert.equal(result.product.wasPrice, '34.99');
  assert.deepEqual(result.product.promotion, { name: 'Offer' });
  assert.equal(normalize([row({ stock_status: 'limited' })]).product.outOfStock, null);
});

test('pack parsing accepts only explicit count shapes', () => {
  for (const pack of ['6', '6x750ml', '750ml × 6', 'Case of 6', '6pk', '75CL x 6 CASE']) assert.equal(explicitPackQuantity(pack), 6);
  assert.equal(explicitPackQuantity('750ml'), null);
  assert.equal(explicitPackQuantity(''), null);
});

test('authenticated five-supplier capture validates exact response shape, depot, and known data conflicts', async () => {
  // Captured 18 Nov 2026 through the authorized session. Signed image URLs were removed.
  const captures = JSON.parse(await fs.readFile(new URL('./fixtures/shopcontrol-2026-11-18.json', import.meta.url), 'utf8'));
  const expected = { united: ['5.33', '31.99', 6], bestway: ['5.75', '34.49', 6], parfetts: ['5.50', '32.99', 6], dhamecha: ['6.79', '6.79', 1] };
  for (const supplier of SHOPCONTROL_SUPPLIERS) {
    const normalized = normalizeShopControlResponse(captures[supplier], { barcode, supplier, branch: ['dhamecha', 'parfetts'].includes(supplier) ? '2' : null });
    if (supplier === 'booker') {
      assert.equal(normalized.status, 'invalid');
      assert.deepEqual(normalized.reasons, ['CONFLICTING_PACK_QUANTITY']);
      continue;
    }
    assert.equal(normalized.status, 'found');
    assert.deepEqual([normalized.product.unitPrice, normalized.product.casePrice, normalized.product.unitsPerCase], expected[supplier]);
    if (supplier === 'dhamecha') {
      assert.equal(normalized.product.outOfStock, false);
      assert.deepEqual(normalized.product.quantityPrices, []);
      assert.deepEqual(normalized.product.warnings, ['ALTERNATE_PRICE_QUANTITY_UNSPECIFIED']);
      assert.equal(normalized.product.evidence.rawPricing[0].price2_pence, 3299);
    }
    if (supplier === 'parfetts') assert.equal(normalized.product.promotion, 'PF162026');
  }
  const mismatched = normalizeShopControlResponse(captures.dhamecha, { barcode, supplier: 'dhamecha', branch: '4' });
  assert.deepEqual(mismatched.reasons, ['BRANCH_MISMATCH']);
  assert.throws(() => normalize({ ok: true, count: 2, results: [row()] }), { code: 'INCOMPLETE_RESPONSE' });
});

test('authentication failure is terminal and raw API error text never escapes', async () => {
  for (const payload of [() => response({}, 401), () => response({ ok: false, error: 'not_signed_in' }), () => new Response('<html><input name="password">Login secret</html>')]) {
    let attempts = 0;
    const client = createShopControlClient({ env: { ...env, PRICE_SYNC_RETRIES: '3' }, fetchImpl: async () => { attempts++; return payload(); } });
    await assert.rejects(client.fetchProduct({ supplier: 'united', barcode }), error => error.code === 'AUTH_REQUIRED' && !error.message.includes('secret'));
    assert.equal(attempts, 1);
  }
  const client = createShopControlClient({ env: {}, fetchImpl: () => assert.fail('must not fetch without credentials') });
  await assert.rejects(client.fetchProduct({ supplier: 'united', barcode }), { code: 'AUTH_REQUIRED' });
});

test('controlled retries honor Retry-After and count every attempted request', async () => {
  const waits = [], seen = [];
  let clock = 0, calls = 0;
  const client = createShopControlClient({ env: { ...env, PRICE_SYNC_RETRIES: '2' },
    now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; },
    fetchImpl: async () => { calls++; return calls === 1 ? response({}, 429, { 'retry-after': '3' }) : response([row()]); },
    onRequest: async event => seen.push(event),
  });
  assert.equal((await client.fetchProduct({ supplier: 'united', barcode })).status, 'found');
  assert.deepEqual(waits, [3000]);
  assert.equal(seen.length, 2);
});

test('global start spacing applies across concurrent suppliers', async () => {
  let clock = 0;
  const starts = [];
  const client = createShopControlClient({ env: { ...env, PRICE_SYNC_REQUEST_INTERVAL_MS: '500' }, now: () => clock,
    sleep: async ms => { clock += ms; }, fetchImpl: async () => { starts.push(clock); return response([row()]); } });
  await Promise.all(SHOPCONTROL_SUPPLIERS.map(supplier => client.fetchProduct({ supplier, barcode })));
  assert.equal(starts.length, 5);
  assert.ok(clock >= 2000);
});

test('long Retry-After waits cancellably and all concurrent suppliers honor the cooldown', async () => {
  let clock = 0, calls = 0;
  const starts = [], waits = [], throttles = [];
  const client = createShopControlClient({ env: { ...env, PRICE_SYNC_RETRIES: '1' }, now: () => clock,
    sleep: async ms => { waits.push(ms); clock += ms; }, onThrottle: event => throttles.push(event),
    fetchImpl: async () => { starts.push(clock); calls++; return calls === 1 ? response({}, 429, { 'retry-after': '120' }) : response([row()]); } });
  const results = await Promise.all(['united', 'booker'].map(supplier => client.fetchProduct({ supplier, barcode })));
  assert.ok(results.every(value => value.status === 'found'));
  assert.equal(calls, 3);
  assert.ok(starts.slice(1).every(value => value >= 120000));
  assert.ok(waits.every(value => value <= 30000));
  assert.ok(throttles.some(value => value.reason === 'RATE_LIMITED' && value.retryAfterMs === 120000));
});

test('exhausted rate retries stop queued workers without more requests and retain retry time', async () => {
  let clock = 0, calls = 0;
  const client = createShopControlClient({ env, now: () => clock, sleep: async ms => { clock += ms; },
    fetchImpl: async () => { calls++; return response({}, 429, { 'retry-after': '90' }); } });
  const results = await Promise.allSettled(['united', 'booker', 'bestway'].map(supplier => client.fetchProduct({ supplier, barcode })));
  assert.equal(calls, 1);
  assert.ok(results.every(value => value.reason.code === 'RATE_LIMITED'));
  assert.equal(results[0].reason.retryAt, new Date(90000).toISOString());
  assert.equal(results.filter(value => value.reason.deferred).length, 2);
});

test('rate cooldown can be interrupted without making another request', async () => {
  const controller = new AbortController(); let calls = 0;
  const client = createShopControlClient({ env: { ...env, PRICE_SYNC_RETRIES: '2' }, now: () => 0,
    sleep: async () => { controller.abort(); throw new DOMException('Aborted', 'AbortError'); },
    fetchImpl: async () => { calls++; return response({}, 429, { 'retry-after': '120' }); } });
  await assert.rejects(client.fetchProduct({ supplier: 'united', barcode, signal: controller.signal }), { code: 'INTERRUPTED' });
  assert.equal(calls, 1);
});

test('access-block HTML and 403 are not mistaken for session expiry or retried logins', async () => {
  for (const result of [() => new Response('<html>Access denied</html>', { status: 403 }), () => new Response('<html>Check your browser</html>')]) {
    let clears = 0, calls = 0;
    const client = createShopControlClient({ env: { PRICE_SYNC_RETRIES: '3', PRICE_SYNC_REQUEST_INTERVAL_MS: '0' },
      sessionFactory: () => ({ configured: true, getCookie: async () => 'session=test', clear() { clears++; } }),
      fetchImpl: async () => { calls++; return result(); } });
    await assert.rejects(client.fetchProduct({ supplier: 'united', barcode }), { code: 'ACCESS_BLOCKED' });
    assert.equal(clears, 0); assert.equal(calls, 1);
  }
});

test('request timeout retries safely and redirects never forward credentials', async () => {
  let calls = 0, clock = 0;
  const client = createShopControlClient({ env: { ...env, PRICE_SYNC_RETRIES: '1' }, now: () => clock, sleep: async ms => { clock += ms; },
    fetchImpl: async () => { calls++; throw new DOMException('timeout private', 'TimeoutError'); } });
  await assert.rejects(client.fetchProduct({ supplier: 'united', barcode }), { code: 'REQUEST_TIMEOUT' });
  assert.equal(calls, 2);
  const redirect = createShopControlClient({ env, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://attacker.test/' } }) });
  await assert.rejects(redirect.fetchProduct({ supplier: 'united', barcode }), { code: 'ACCESS_BLOCKED' });
  assert.throws(() => createShopControlClient({ env: { SHOPCONTROL_API_URL: 'http://example.test/' } }), { code: 'INVALID_CONFIG' });
  assert.throws(() => createShopControlClient({ env: { SHOPCONTROL_API_URL: 'https://user:password@example.test/' } }), { code: 'INVALID_CONFIG' });
});

test('automatic authorized session is refreshed once after expiry', async () => {
  let generations = 0, clears = 0;
  const cookies = [];
  const client = createShopControlClient({ env: { SHOPCONTROL_USERNAME: 'configured', SHOPCONTROL_PASSWORD: 'private', PRICE_SYNC_RETRIES: '0', PRICE_SYNC_REQUEST_INTERVAL_MS: '0' },
    sessionFactory: () => ({ configured: true, getCookie: async () => `session=${++generations}`, clear() { clears++; } }),
    fetchImpl: async (_url, options) => { cookies.push(options.headers.Cookie); return cookies.length === 1 ? response({}, 401) : response([row()]); },
  });
  assert.equal((await client.fetchProduct({ supplier: 'united', barcode })).status, 'found');
  assert.equal(clears, 1);
  assert.deepEqual(cookies, ['session=1', 'session=2']);
});

test('sign-in 429 shares the product cooldown and is not retried as authentication', async () => {
  let clock = 0, signins = 0, clears = 0;
  const starts = [];
  const client = createShopControlClient({ env: { PRICE_SYNC_RETRIES: '1', PRICE_SYNC_REQUEST_INTERVAL_MS: '0' }, now: () => clock,
    sleep: async ms => { clock += ms; },
    sessionFactory: () => ({ configured: true, getCookie: async () => {
      signins++;
      if (signins === 1) throw Object.assign(new Error('private'), { code: 'RATE_LIMITED', retryAfterMs: 120000 });
      return 'session=authorized';
    }, clear() { clears++; } }),
    fetchImpl: async () => { starts.push(clock); return response([row()]); } });
  const results = await Promise.all(['united', 'booker'].map(supplier => client.fetchProduct({ supplier, barcode })));
  assert.ok(results.every(value => value.status === 'found'));
  assert.equal(clears, 0);
  assert.ok(starts.every(value => value >= 120000));
});

test('saved cooldown survives resume and Retry-After accepts an HTTP date', async () => {
  let clock = Date.parse('2026-11-18T20:00:00Z'), calls = 0;
  const starts = [], initial = clock;
  const client = createShopControlClient({ env: { ...env, PRICE_SYNC_RETRIES: '1' }, now: () => clock,
    sleep: async ms => { clock += ms; },
    fetchImpl: async () => { starts.push(clock); calls++; return calls === 1
      ? response({}, 429, { 'retry-after': new Date(initial + 180000).toUTCString() }) : response([row()]); } });
  client.restoreThrottle({ retryAt: new Date(initial + 90000).toISOString(), intervalMs: 2000 });
  assert.equal((await client.fetchProduct({ supplier: 'united', barcode })).status, 'found');
  assert.deepEqual(starts, [initial + 90000, initial + 180000]);
});

test('a rejected login stops queued suppliers without repeated credential attempts', async () => {
  let signins = 0;
  const client = createShopControlClient({ env: {}, sessionFactory: () => ({ configured: true, getCookie: async () => {
    signins++; throw Object.assign(new Error('private'), { code: 'AUTH_REQUIRED' });
  } }), fetchImpl: () => assert.fail('must not query products without a session') });
  const results = await Promise.allSettled(SHOPCONTROL_SUPPLIERS.map(supplier => client.fetchProduct({ supplier, barcode })));
  assert.equal(signins, 1);
  assert.ok(results.every(value => value.reason.code === 'AUTH_REQUIRED'));
  assert.equal(results.filter(value => value.reason.deferred).length, 4);
});

test('concurrent suppliers use the renewed session and retain response cookie rotation', async () => {
  let current = 'session=expired', signins = 0, clears = 0;
  const seen = [];
  const client = createShopControlClient({ env: { PRICE_SYNC_RETRIES: '0', PRICE_SYNC_REQUEST_INTERVAL_MS: '0' },
    sessionFactory: () => ({ configured: true, getCookie: async () => { if (!current) { signins++; current = 'session=renewed'; } return current; },
      clear(stale) { assert.equal(stale, current); current = ''; clears++; },
      captureResponse(response, used) { if (response.headers.has('set-cookie')) { assert.equal(used, current); current = 'session=rotated'; } },
    }),
    fetchImpl: async (_url, init) => {
      seen.push(init.headers.Cookie);
      if (seen.length === 1) return response({}, 401);
      return response([row()], 200, seen.length === 2 ? { 'set-cookie': 'session=rotated' } : {});
    } });
  const results = await Promise.all(['united', 'booker', 'bestway'].map(supplier => client.fetchProduct({ supplier, barcode })));
  assert.ok(results.every(value => value.status === 'found'));
  assert.equal(signins, 1); assert.equal(clears, 1);
  assert.deepEqual(seen, ['session=expired', 'session=renewed', 'session=rotated', 'session=rotated']);
});
