import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShopControlSession } from '../scripts/lib/shopControlSession.js';

const env = { SHOPCONTROL_USERNAME: 'test@example.test', SHOPCONTROL_PASSWORD: 'test-secret' };
function fixture() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), ...init });
    const step = (calls.length - 1) % 4;
    if (step === 0) return new Response('<form></form>', { headers: { 'set-cookie': 'PHPSESSID=session; Secure; HttpOnly; Path=/' } });
    if (step === 1) {
      assert.equal(init.method, 'POST');
      assert.equal(new URLSearchParams(init.body).get('username'), env.SHOPCONTROL_USERNAME);
      assert.equal(new URLSearchParams(init.body).get('password'), env.SHOPCONTROL_PASSWORD);
      assert.equal(init.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: '/tillpc/pricebook/?auth=one-time-token' } });
    }
    if (step === 2) return new Response(null, { status: 302, headers: { location: '/tillpc/pricebook/', 'set-cookie': 'pb_auth=authorized-session; Secure; HttpOnly; Path=/' } });
    return new Response('<title>Price Book</title>');
  };
  return { calls, fetchImpl };
}

test('normal authorized login follows same-service handoff and keeps cookies only in memory', async () => {
  const f = fixture();
  const session = createShopControlSession({ env, fetchImpl: f.fetchImpl });
  assert.equal(session.configured, true);
  const [a, b] = await Promise.all([session.getCookie(), session.getCookie()]);
  assert.equal(a, b);
  assert.match(a, /pb_auth=authorized-session/);
  assert.equal(f.calls.length, 4);
  assert.equal(await session.getCookie(), a);
  assert.equal(f.calls.length, 4);
  session.clear();
  await session.getCookie();
  assert.equal(f.calls.length, 8);
});

test('password credentials cannot be sent to a configurable third-party origin', () => {
  assert.throws(() => createShopControlSession({ env: { ...env, SHOPCONTROL_API_URL: 'https://elsewhere.test/api' } }), e => e.code === 'CONFIG_REQUIRED');
});

test('failed login and external redirects fail without exposing credentials or tokens', async () => {
  for (const location of [null, 'https://elsewhere.test/?auth=private-token', '/login/?failed=1']) {
    let calls = 0;
    const session = createShopControlSession({ env, fetchImpl: async () => {
      calls++;
      if (calls === 1) return new Response('login', { headers: { 'set-cookie': 'PHPSESSID=secret' } });
      return new Response('bad password', location ? { status: 302, headers: { location } } : {});
    } });
    await assert.rejects(session.getCookie(), e => e.code === 'AUTH_REQUIRED' && !e.message.includes('secret') && !e.message.includes('private-token'));
    assert.equal(calls, 2);
  }
});

test('a landing-page redirect to another origin is never followed', async () => {
  let calls = 0;
  const session = createShopControlSession({ env, fetchImpl: async () => {
    calls++;
    if (calls === 1) return new Response('login', { headers: { 'set-cookie': 'PHPSESSID=secret' } });
    return new Response(null, { status: 302, headers: { location: calls === 2 ? '/tillpc/pricebook/?auth=token' : 'https://elsewhere.test/' } });
  } });
  await assert.rejects(session.getCookie(), e => e.code === 'AUTH_REQUIRED');
  assert.equal(calls, 3);
});

test('sign-in throttling and server failures preserve their status and Retry-After', async () => {
  for (const [status, code] of [[429, 'RATE_LIMITED'], [503, 'API_UNAVAILABLE'], [403, 'ACCESS_BLOCKED']]) {
    let calls = 0;
    const session = createShopControlSession({ env, fetchImpl: async () => {
      calls++; return new Response('private server body', { status, headers: { 'retry-after': '120' } });
    } });
    await assert.rejects(session.getCookie(), e => e.code === code && e.retryAfterMs === 120000 && e.httpStatus === status && !e.message.includes('private'));
    assert.equal(calls, 1);
  }
});

test('cookie rotation is retained and a stale request cannot clear a newer session', async () => {
  const f = fixture();
  const session = createShopControlSession({ env, fetchImpl: f.fetchImpl });
  const old = await session.getCookie();
  session.captureResponse(new Response(null, { headers: { 'set-cookie': 'pb_auth=rotated; Path=/; HttpOnly' } }), old);
  const current = await session.getCookie();
  assert.match(current, /pb_auth=rotated/);
  session.clear(old);
  session.captureResponse(new Response(null, { headers: { 'set-cookie': 'pb_auth=stale; Path=/' } }), old);
  assert.equal(await session.getCookie(), current);
  assert.equal(f.calls.length, 4);
  session.clear(current);
  await Promise.all([session.getCookie(), session.getCookie()]);
  assert.equal(f.calls.length, 8);
});
