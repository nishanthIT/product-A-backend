import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import { verifyServiceSchema } from '../src/services/serviceReadiness.js';
import { serviceError } from '../src/services/serviceErrors.js';

function database(query) {
  return { ...Object.fromEntries(Prisma.dmmf.datamodel.models.map(model => [model.name[0].toLowerCase() + model.name.slice(1), {}])), $queryRawUnsafe: query };
}
test('healthy startup validates every service in a single read', async () => {
  const queries = [];
  const state = await verifyServiceSchema(database(async query => { queries.push(query); return [{ ready: 1 }]; }));
  assert.equal(queries.length, 1);
  assert.equal(state.security, 'ready');
});
test('missing contextual table reports a targeted migration without leaking database diagnostics', async () => {
  const missing = () => Object.assign(new Error('sensitive database diagnostic'), { code: 'P2010', meta: { code: '42P01', message: 'sensitive connection detail' } });
  await assert.rejects(verifyServiceSchema(database(async query => {
    if (query.includes('FROM "SecurityAccountState"')) throw missing();
    return [];
  })), error => {
    const result = serviceError(error);
    assert.equal(result.service, 'security');
    assert.equal(result.table, 'SecurityAccountState');
    assert.match(result.action, /security:migrate -- --apply/);
    assert.ok(!JSON.stringify(result).includes('sensitive'));
    return true;
  });
});
