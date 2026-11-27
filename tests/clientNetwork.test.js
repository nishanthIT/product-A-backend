import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { clientNetwork, maskClientAddress, normalizeClientAddress, publicClientAddress } from '../src/services/clientNetwork.js';
import { trustedProxySetting } from '../src/middleware/httpSecurity.js';

test('private, loopback, carrier NAT, reserved and malformed addresses never claim to be public', () => {
  for (const ip of ['127.0.0.1', '::1', '10.3.4.5', '172.31.1.9', '192.168.3.4', '100.64.0.1', '169.254.1.3', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '2001:db8::1', '8.8.8.8, 1.1.1.1', 'fe80::1%eth0', 'garbage']) {
    assert.equal(publicClientAddress(ip), null, ip);
    assert.equal(maskClientAddress(ip), 'Unknown / Internal');
  }
  assert.equal(normalizeClientAddress('0:0:0:0:0:ffff:0808:0808'), '8.8.8.8');
  assert.equal(publicClientAddress('2606:4700:4700::1111'), '2606:4700:4700::1111');
  assert.equal(maskClientAddress('8.8.4.4'), '8.8.*.*');
  assert.equal(maskClientAddress('2606:4700:4700::1111'), '2606:4700:…/32');
});

test('Express trusts forwarded addresses only from configured peers, walking past trusted hops', async () => {
  const app = express();
  app.set('trust proxy', trustedProxySetting(''));
  app.get('/', (req, res) => res.json(clientNetwork(req)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const get = async headers => (await fetch(url, { headers })).json();
  try {
    assert.equal((await get({ 'X-Forwarded-For': '8.8.8.8' })).sourceIp, null);
    app.set('trust proxy', trustedProxySetting('127.0.0.1/32'));
    assert.equal((await get({ 'X-Forwarded-For': '8.8.8.8' })).sourceIp, '8.8.8.8');
    assert.equal((await get({ 'X-Forwarded-For': '1.1.1.1, 8.8.8.8' })).sourceIp, '8.8.8.8');
    assert.equal((await get({ 'X-Forwarded-For': '::ffff:8.8.4.4' })).sourceIp, '8.8.4.4');
    assert.equal((await get({})).sourceIp, null);
    assert.equal((await get({ 'X-Forwarded-For': '192.168.1.1' })).networkLabel, 'Unknown / Internal');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
