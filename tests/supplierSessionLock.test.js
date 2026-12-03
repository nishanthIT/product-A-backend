import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { withSupplierSession } from '../src/services/supplierScraping/sessionLock.js';

test('account checks exclude competing updates and release their lock after errors',async()=>{
  let owned=false,releaseCount=0,unlockCount=0;
  const db={async connect(){const client=new EventEmitter();client.query=async sql=>{
    if(sql.includes('pg_try_advisory_lock')){const locked=!owned;if(locked)owned=true;return {rows:[{locked}]};}
    owned=false;unlockCount++;return {rows:[]};
  };client.release=()=>releaseCount++;return client;}};
  let entered,release;const started=new Promise(r=>entered=r),wait=new Promise(r=>release=r);
  const first=withSupplierSession(db,'BESTWAY',async()=>{entered();await wait;throw Error('Fixture failure');});
  await started;await assert.rejects(withSupplierSession(db,'BESTWAY',()=>assert.fail('Must not update')),/in progress/);
  release();await assert.rejects(first,/Fixture failure/);assert.equal(owned,false);assert.equal(releaseCount,2);assert.equal(unlockCount,1);
  assert.equal(await withSupplierSession(db,'BESTWAY',async()=>42),42);
});

test('an unlock failure discards the database connection instead of returning a held session lock to the pool',async()=>{
  const connection=new EventEmitter();let discarded;
  connection.query=async sql=>{if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};throw Error('Connection failed during unlock');};
  connection.release=error=>{discarded=error;};
  await assert.rejects(withSupplierSession({connect:async()=>connection},'BESTWAY',async()=>true),/during unlock/);
  assert.ok(discarded);assert.equal(connection.listenerCount('error'),0);
});
