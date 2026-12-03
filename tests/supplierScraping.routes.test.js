import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSupplierScrapingRouter } from '../src/routes/supplierScrapingRoutes.js';
import { suppliers } from '../src/services/supplierScraping/core.js';

const activeStatuses = ['QUEUED', 'RUNNING', 'PAUSE_REQUESTED', 'PAUSED', 'STOP_REQUESTED', 'AUTH_REQUIRED', 'INTERRUPTED', 'SYNCING'];
const savedJob = (status = 'PAUSED') => ({
  id: 'saved-dhamecha-job', supplier: 'DHAMECHA', shopId: suppliers.DHAMECHA.id,
  status, generation: 2, progress: { processed: 7 }, checkpoint: { retained: true },
  leaseOwner: null, leaseUntil: null,
});

class FakeDatabase {
  constructor(events, jobs = []) { this.events = events; this.jobs = structuredClone(jobs); this.inserts = 0; this.updates = 0; }
  async connect() { this.events.push('connect'); return this; }
  release() { this.events.push('release'); }
  async query(sql, args = []) {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) { this.events.push(sql); return { rows: [] }; }
    if (sql.startsWith('SELECT pg_advisory_unlock')) return { rows: [] };
    if (sql.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked:true }] };
    if (sql.startsWith('SELECT pg_try_advisory_xact_lock')) return { rows: [{ locked:true }] };
    if (sql.startsWith('SELECT count(*)::int total')) {
      const rows=this.records.filter(row=>row.reviewToken===args[1]||row.status==='SYNCED');
      return { rows:[{total:rows.length,eligible:rows.filter(r=>r.status==='ELIGIBLE').length,blocked:rows.filter(r=>r.status==='BLOCKED').length,synced:rows.filter(r=>r.status==='SYNCED').length}] };
    }
    if (sql.startsWith('SELECT review FROM "SupplierScrapeRecord"')) {
      this.lastReviewArgs=args;
      return { rows:this.records.filter(row=>(row.reviewToken===args[3]||row.status==='SYNCED')&&(!args[4]||row.status===args[4])).slice(args[2],args[2]+args[1]).map(review=>({review})) };
    }
    if (sql.startsWith('SELECT count(*)::int n FROM "SupplierScrapeRecord"')) return { rows:[{n:0}] };
    if (sql.startsWith('SELECT id,status FROM "SupplierScrapeJob"')) {
      this.events.push('active-job-check');
      return { rows: this.jobs.filter(j => j.supplier === args[0] && activeStatuses.includes(j.status)).slice(0, 1) };
    }
    if (sql.startsWith('SELECT * FROM "SupplierScrapeJob" WHERE supplier=')) {
      return { rows: this.jobs.filter(j => j.supplier === args[0]).slice(-1) };
    }
    if (sql.startsWith('SELECT "completedAt" FROM "SupplierScrapeJob"')) return { rows: [] };
    if (sql.startsWith('SELECT * FROM "SupplierScrapeJob" WHERE id=')) {
      this.events.push(sql.endsWith('FOR UPDATE') ? 'lock-job' : 'read-job');
      return { rows: this.jobs.filter(j => j.id === args[0]) };
    }
    if (sql.startsWith('SELECT id,"shopType" FROM "Shop"')) return { rows: [{ id: args[0], shopType: 'WHOLESALE' }] };
    if (sql.startsWith('INSERT INTO "SupplierScrapeJob"')) {
      this.events.push('insert-job'); this.inserts += 1;
      const job = { id: args[0], supplier: args[1], shopId: args[2], status: 'QUEUED', createdBy: args[3], progress: {} };
      this.jobs.push(job); return { rows: [job] };
    }
    if (sql.startsWith('UPDATE "SupplierScrapeJob" SET status=')) {
      this.events.push('update-job'); this.updates += 1;
      const job = this.jobs.find(j => j.id === args[0]);
      Object.assign(job, { status: args[1], command: args[2] });
      return { rows: [job] };
    }
    if (sql.startsWith('INSERT INTO "SupplierScrapeLog"')) { this.events.push('log'); return { rows: [] }; }
    throw new Error(`Unexpected query in supplier route test: ${sql}`);
  }
}

async function fixture(t, { jobs = [], prepare = async () => ({ available: true }), accounts } = {}) {
  const events = [], db = new FakeDatabase(events, jobs);
  const app = express(); app.use(express.json());
  // Test only the router's authorization gate. Production's parent admin
  // router separately authenticates tokens before assigning req.user.
  app.use((req, _res, next) => {
    if (req.headers['x-test-role']) req.user = { id: 17, userType: req.headers['x-test-role'] };
    next();
  });
  app.use('/scraping', createSupplierScrapingRouter({
    ...(accounts?{accounts}:{}),
    getDatabase: () => { events.push('database'); return db; },
    check: async supplier => { events.push(`check:${supplier}`); return { available: false, prerequisite: 'Android session is offline.' }; },
    prepareDhamecha: async () => { events.push('prepare'); return prepare(); },
    prepareBestway: async () => { events.push('prepare-bestway'); return prepare(); },
    prepareActivehub: async () => { events.push('prepare-activehub'); return prepare(); },
  }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = async (pathname, { method = 'POST', role = 'ADMIN', body = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/scraping${pathname}`, {
      method, headers: { ...(role ? { 'x-test-role': role } : {}), 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  return { events, db, request };
}

test('Start can prepare an offline Dhamecha session and queue only after preparation succeeds', async t => {
  const f = await fixture(t);
  const before = await f.request('/suppliers', { method: 'GET' });
  assert.equal(before.body.suppliers.find(s => s.key === 'DHAMECHA').available, false);
  const response = await f.request('/jobs', { body: { supplier: 'DHAMECHA' } });
  assert.equal(response.status, 202);
  assert.equal(response.body.job.status, 'QUEUED');
  assert.equal(response.body.job.supplier, 'DHAMECHA');
  assert.equal(f.db.inserts, 1);
  assert.ok(f.events.indexOf('active-job-check') < f.events.indexOf('prepare'));
  assert.ok(f.events.indexOf('prepare') < f.events.indexOf('insert-job'));
  assert.ok(f.events.includes('COMMIT'));
});

test('Start waits for preparation to finish before creating any job', async t => {
  let release, reportEntered;
  const entered = new Promise(resolve => { reportEntered = resolve; });
  const readiness = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { prepare: () => { reportEntered(); return readiness; } });
  const pending = f.request('/jobs', { body: { supplier: 'DHAMECHA' } });
  await entered;
  assert.equal(f.db.inserts, 0);
  assert.equal(f.events.includes('BEGIN'), false);
  release({ available: true });
  assert.equal((await pending).status, 202);
  assert.equal(f.db.inserts, 1);
});

test('AUTH_REQUIRED preparation returns 409 and does not create a job', async t => {
  const f = await fixture(t, { prepare: async () => ({ available: false, code: 'AUTH_REQUIRED', prerequisite: 'Log in to Dhamecha on the Android device.' }) });
  const response = await f.request('/jobs', { body: { supplier: 'DHAMECHA' } });
  assert.equal(response.status, 409);
  assert.match(response.body.error, /Log in to Dhamecha/);
  assert.equal(f.db.inserts, 0);
  assert.equal(f.db.jobs.length, 0);
  assert.equal(f.events.includes('BEGIN'), false);
});

test('an existing active job rejects Start before touching the Android session', async t => {
  const f = await fixture(t, { jobs: [savedJob('RUNNING')], prepare: async () => { throw new Error('Must not touch a running session'); } });
  const response = await f.request('/jobs', { body: { supplier: 'DHAMECHA' } });
  assert.equal(response.status, 409);
  assert.match(response.body.error, /already has an active job/);
  assert.equal(f.events.includes('prepare'), false);
  assert.equal(f.db.inserts, 0);
  assert.deepEqual(f.db.jobs, [savedJob('RUNNING')]);
});

test('Resume preserves the saved job and checkpoint when session readiness fails', async t => {
  const original = savedJob('AUTH_REQUIRED');
  const f = await fixture(t, { jobs: [original], prepare: async () => ({ available: false, prerequisite: 'Dhamecha login needs renewal.' }) });
  const response = await f.request(`/jobs/${original.id}/resume`);
  assert.equal(response.status, 409);
  assert.match(response.body.error, /login needs renewal/);
  assert.equal(f.db.updates, 0);
  assert.equal(f.db.inserts, 0);
  assert.deepEqual(f.db.jobs, [original]);
  assert.equal(f.events.includes('BEGIN'), false);
});

test('successful Resume queues the existing job and retains its checkpoint', async t => {
  const original = savedJob();
  const f = await fixture(t, { jobs: [original] });
  const response = await f.request(`/jobs/${original.id}/resume`);
  assert.equal(response.status, 200);
  assert.equal(response.body.job.id, original.id);
  assert.equal(response.body.job.status, 'QUEUED');
  assert.equal(response.body.job.checkpoint, undefined);
  assert.deepEqual(f.db.jobs[0].checkpoint, original.checkpoint);
  assert.equal(f.db.inserts, 0);
  assert.equal(f.db.updates, 1);
  assert.ok(f.events.indexOf('prepare') < f.events.indexOf('update-job'));
});

test('Start and Resume require an admin before preparing or accessing the database', async t => {
  const f = await fixture(t, { jobs: [savedJob()] });
  for (const pathname of ['/jobs', '/jobs/saved-dhamecha-job/resume']) {
    assert.equal((await f.request(pathname, { role: null, body: { supplier: 'DHAMECHA' } })).status, 401);
    assert.equal((await f.request(pathname, { role: 'CUSTOMER', body: { supplier: 'DHAMECHA' } })).status, 403);
    assert.equal((await f.request(pathname, { role: 'EMPLOYEE', body: { supplier: 'DHAMECHA' } })).status, 403);
  }
  assert.deepEqual(f.events, []);
});

test('Bestway Start verifies its session before queuing and rejects a duplicate without reauthentication',async t=>{
  const f=await fixture(t);
  const response=await f.request('/jobs',{body:{supplier:'BESTWAY'}});
  assert.equal(response.status,202);assert.equal(response.body.job.supplier,'BESTWAY');
  assert.ok(f.events.indexOf('prepare-bestway')<f.events.indexOf('insert-job'));
  assert.equal((await f.request('/jobs',{body:{supplier:'BESTWAY'}})).status,409);
  assert.equal(f.events.filter(e=>e==='prepare-bestway').length,1);
});

test('Bestway failed Start creates no job and failed Resume retains its checkpoint',async t=>{
  const prepare=async()=>({available:false,prerequisite:'Bestway login needs attention.'});
  const f=await fixture(t,{prepare});
  assert.equal((await f.request('/jobs',{body:{supplier:'BESTWAY'}})).status,409);
  assert.equal(f.db.inserts,0);
  const original={...savedJob('AUTH_REQUIRED'),supplier:'BESTWAY',shopId:suppliers.BESTWAY.id};
  const resume=await fixture(t,{prepare,jobs:[original]});
  assert.equal((await resume.request(`/jobs/${original.id}/resume`)).status,409);
  assert.deepEqual(resume.db.jobs,[original]);assert.equal(resume.db.updates,0);
});
test('ActiveHub Start verifies catalogue access and queues the exact existing Costcutter supplier',async t=>{
 const f=await fixture(t);const response=await f.request('/jobs',{body:{supplier:'COSTCUTTER'}});
 assert.equal(response.status,202);assert.equal(response.body.job.supplier,'COSTCUTTER');assert.equal(response.body.job.shopId,suppliers.COSTCUTTER.id);
 assert.ok(f.events.indexOf('prepare-activehub')<f.events.indexOf('insert-job'));
 assert.equal((await f.request('/jobs',{body:{supplier:'COSTCUTTER'}})).status,409);
 assert.equal(f.events.filter(e=>e==='prepare-activehub').length,1);
});

test('Needs attention filters pages without changing global synchronization counts or approval',async t=>{
  const job={...savedJob('COMPLETED'),syncStatus:'IDLE',reviewToken:'current-review',review:{mappingVersion:'supplier-scraping-v3',summary:{newProducts:1}}};
  const f=await fixture(t,{jobs:[job]});
  f.db.records=[
    {id:'synced',status:'SYNCED',reviewToken:'older-review'},
    {id:'eligible',status:'ELIGIBLE',reviewToken:'current-review'},
    {id:'blocked-a',status:'BLOCKED',reviewToken:'current-review'},
    {id:'blocked-b',status:'BLOCKED',reviewToken:'current-review'},
    {id:'stale',status:'BLOCKED',reviewToken:'older-review'},
  ];
  const filtered=await f.request(`/jobs/${job.id}/review?status=BLOCKED&page=2&limit=1`,{method:'GET'});
  assert.equal(filtered.status,200);assert.deepEqual(filtered.body.rows.map(r=>r.id),['blocked-b']);
  assert.equal(filtered.body.total,2);assert.equal(filtered.body.page,2);
  assert.deepEqual(filtered.body.summary,{newProducts:1,total:4,eligible:1,blocked:2,synced:1});
  assert.equal(filtered.body.reviewToken,'current-review');
  assert.deepEqual(f.db.lastReviewArgs,[job.id,1,1,'current-review','BLOCKED']);
  f.db.records.find(r=>r.id==='blocked-b').status='ELIGIBLE';
  const corrected=await f.request(`/jobs/${job.id}/review?status=BLOCKED&page=2&limit=1`,{method:'GET'});
  assert.equal(corrected.body.page,1);assert.equal(corrected.body.total,1);assert.deepEqual(corrected.body.rows.map(r=>r.id),['blocked-a']);
  const all=await f.request(`/jobs/${job.id}/review`,{method:'GET'});
  assert.equal(all.body.total,4);assert.equal(all.body.rows.length,4);assert.equal(all.body.summary.blocked,1);
  const invalid=await f.request(`/jobs/${job.id}/review?status=ELIGIBLE`,{method:'GET'});
  assert.equal(invalid.status,400);assert.equal(f.db.updates,0);
});

test('supplier account endpoints require admin authorization before reading or writing credentials',async t=>{
  const f=await fixture(t,{accounts:{account(){throw Error('No access allowed');},save(){throw Error('No access allowed');}}});
  for(const role of [null,'CUSTOMER','EMPLOYEE'])for(const method of ['GET','POST']){
    assert.equal((await f.request('/suppliers/BESTWAY/account',{method,role})).status,role?403:401);
  }
  assert.deepEqual(f.events,[]);
});
test('account update checks credentials and resumes the same interrupted job without losing its checkpoint',async t=>{
  const original={...savedJob('INTERRUPTED'),supplier:'BESTWAY'};let saved=0;
  const f=await fixture(t,{jobs:[original],accounts:{async save(key,body,job){assert.equal(key,'BESTWAY');assert.equal(job.id,original.id);saved++;}}});
  const response=await f.request('/suppliers/BESTWAY/account',{body:{login:'fixture@example.test',password:'fixture',accountScope:'same'}});
  assert.equal(response.status,202);assert.equal(saved,1);assert.equal(response.body.accountSaved,true);
  assert.equal(response.body.job.id,original.id);assert.equal(response.body.job.status,'QUEUED');assert.deepEqual(f.db.jobs[0].checkpoint,original.checkpoint);
  assert.equal(f.db.inserts,0);assert.doesNotMatch(JSON.stringify(response.body),/fixture@example|password/);
});
test('account save reports verification failure accurately and preserves interrupted results',async t=>{
  const original={...savedJob('AUTH_REQUIRED'),supplier:'BESTWAY'};let saved=0;
  const f=await fixture(t,{jobs:[original],accounts:{async save(){saved++;}},prepare:async()=>({available:false,code:'login_required',prerequisite:'Bestway sign-in was not completed.'})});
  const response=await f.request('/suppliers/BESTWAY/account');assert.equal(response.status,409);assert.equal(saved,1);
  assert.equal(response.body.accountSaved,true);assert.equal(response.body.recovery.category,'account');assert.deepEqual(f.db.jobs[0],original);
});
test('running and still-leased workers cannot have credentials replaced',async t=>{
  for(const original of [{...savedJob('RUNNING'),supplier:'BESTWAY'},{...savedJob('INTERRUPTED'),supplier:'BESTWAY',leaseOwner:'worker',leaseUntil:new Date(Date.now()+60000)}]){
    let saves=0;const f=await fixture(t,{jobs:[original],accounts:{async save(){saves++;}}});
    assert.equal((await f.request('/suppliers/BESTWAY/account')).status,409);assert.equal(saves,0);assert.ok(!f.events.includes('prepare-bestway'));
  }
});
test('new account queues collection only after verification, and setup diagnostics retain their error code',async t=>{
  const f=await fixture(t,{accounts:{async save(){}}});
  assert.equal((await f.request('/suppliers/COSTCUTTER/account')).status,202);assert.equal(f.db.inserts,1);
  const broken=await fixture(t,{prepare:async()=>({available:false,code:'ADB_MISSING',prerequisite:'Android adb is missing on this worker.'})});
  const response=await broken.request('/jobs',{body:{supplier:'DHAMECHA'}});assert.equal(response.body.recovery.code,'ADB_MISSING');assert.equal(response.body.recovery.category,'worker');
});
