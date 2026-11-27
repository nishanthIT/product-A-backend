import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import {
  createSupplierScrapingSupervisor, supplierScrapingWorkerEnabled,
} from '../src/services/supplierScraping/supervisor.js';

function fixture(env = {}) {
  const children = [], timers = [], calls = [];
  const supervisor = createSupplierScrapingSupervisor({
    env,
    forkWorker(script, args, options) {
      const child = new EventEmitter();
      child.pid = 100 + children.length;
      child.signals = [];
      child.kill = signal => { child.signals.push(signal); return true; };
      children.push(child); calls.push({ script, args, options });
      return child;
    },
    schedule(callback, delay) {
      const timer = { callback, delay, cancelled: false, unref() {} };
      timers.push(timer); return timer;
    },
    cancel(timer) { timer.cancelled = true; },
  });
  return { ...supervisor, children, timers, calls };
}

test('local development starts a separate worker; production requires explicit enablement', async () => {
  assert.equal(supplierScrapingWorkerEnabled({}), true);
  assert.equal(supplierScrapingWorkerEnabled({ NODE_ENV: 'production' }), false);
  assert.equal(supplierScrapingWorkerEnabled({ NODE_ENV: 'production', SUPPLIER_SCRAPING_WORKER_ENABLED: 'true' }), true);
  assert.equal(supplierScrapingWorkerEnabled({ SUPPLIER_SCRAPING_WORKER_ENABLED: 'false' }), false);
  const disabled = fixture({ NODE_ENV: 'production' });
  await disabled.start()();
  assert.equal(disabled.children.length, 0);
  assert.equal(disabled.status.state, 'disabled');
  const local = fixture();
  const stop = local.start();
  assert.equal(local.start(), stop);
  assert.equal(local.children.length, 1);
  assert.match(local.calls[0].script, /scripts\/supplierScrapeWorker\.js$/);
  assert.deepEqual(local.calls[0].options.execArgv, []);
  local.children[0].emit('spawn');
  assert.equal(local.status.state, 'running');
  assert.equal(local.status.pid, 100);
  const draining = stop(); local.children[0].emit('exit', 0); await draining;
});

test('unexpected exit restarts once after five seconds and startup failures retry', async () => {
  const f = fixture(); f.start();
  f.children[0].emit('error', new Error('worker failure'));
  f.children[0].emit('exit', 1);
  assert.equal(f.status.state, 'restarting');
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].delay, 5000);
  f.timers[0].callback();
  assert.equal(f.children.length, 2);
  assert.equal(f.status.restarts, 1);
  f.children[1].emit('spawn');
  assert.equal(f.status.state, 'running');
  f.children[1].emit('error', new Error('failed signal'));
  assert.equal(f.status.state, 'running');
  assert.equal(f.timers.length, 1);
  const draining = f.stop(); f.children[1].emit('exit', 0); await draining;
});

test('shutdown sends SIGTERM once, waits for checkpoint drain, and never restarts or force-kills', async () => {
  const f = fixture(); f.start(); f.children[0].emit('spawn');
  const draining = f.stop();
  assert.equal(f.stop(), draining);
  assert.equal(f.status.state, 'stopping');
  assert.deepEqual(f.children[0].signals, ['SIGTERM']);
  let settled = false; draining.then(() => { settled = true; });
  await Promise.resolve(); assert.equal(settled, false);
  f.children[0].emit('exit', 0); await draining;
  assert.equal(f.status.state, 'stopped');
  assert.equal(f.timers.length, 0);
  const waiting = fixture(); waiting.start(); waiting.children[0].emit('exit', 1);
  await waiting.stop();
  assert.equal(waiting.timers[0].cancelled, true);
  waiting.timers[0].callback();
  assert.equal(waiting.children.length, 1);
});

test('worker drains its database when the API IPC connection disappears',async t=>{
  const moduleUrl=new URL('../src/services/supplierScraping/worker.js',import.meta.url).href;
  const source=`import {runWorker} from ${JSON.stringify(moduleUrl)};
    let announced=false,closed=false;
    const db={async query(){if(!announced){announced=true;process.send({ready:true});}return {rows:[],rowCount:0};},async connect(){return this;},release(){},async end(){closed=true;}};
    await runWorker(db);if(!closed)throw Error('Database was not drained');console.log('drained');`;
  const child=spawn(process.execPath,['--input-type=module','-e',source],{stdio:['ignore','pipe','pipe','ipc']});
  let output='';child.stdout.on('data',chunk=>{output+=chunk;});
  const timer=setTimeout(()=>child.kill('SIGKILL'),6000);
  t.after(()=>{clearTimeout(timer);if(child.exitCode===null)child.kill('SIGKILL');});
  const ended=once(child,'exit');await once(child,'message');child.disconnect();
  const [code]=await ended;assert.equal(code,0);assert.match(output,/drained/);
});
