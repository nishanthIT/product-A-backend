import test from 'node:test';
import assert from 'node:assert/strict';
import { processSecurityCandidates, securityCandidateStatus } from '../src/services/securityIncidents.js';
import { setRealtimeServer } from '../src/services/realtime.js';

test('a post-commit state read failure evicts protected subscriptions and remains observable', async () => {
  const outage = Object.assign(new Error('State unavailable after commit'), { code: 'POST_COMMIT_READ_FAILURE' });
  const order = [], left = [];
  const failures = securityCandidateStatus.failures;
  const db = {
    // Model a successfully committed job; its follow-up read is the failed
    // dependency under test. No configured database or live socket is touched.
    $transaction: async () => { order.push('committed'); return { id: 'committed-incident', subjectKey: 'CUSTOMER:42', severity: 'high' }; },
    securityAccountState: { findUnique: async () => { order.push('state-read-failed'); throw outage; } },
  };
  setRealtimeServer({ in: room => {
    assert.equal(room, 'user_CUSTOMER_42');
    return { fetchSockets: async () => {
      order.push('evicted');
      return [{ rooms: new Set(['user_CUSTOMER_42', 'shop_alpha_lists', 'shop_bravo_lists', 'chat_alpha']), leave: async room => left.push(room) }];
    } };
  } });
  try {
    await assert.rejects(processSecurityCandidates({ db, limit: 1 }), error => error === outage);
    assert.deepEqual(order, ['committed', 'state-read-failed', 'evicted']);
    assert.deepEqual(left, ['shop_alpha_lists', 'shop_bravo_lists']);
    assert.equal(securityCandidateStatus.failures, failures + 1);
    assert.ok(securityCandidateStatus.lastFailureAt);
  } finally { setRealtimeServer(null); }
});
