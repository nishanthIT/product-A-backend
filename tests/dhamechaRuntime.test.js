import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createDhamechaRuntime } from '../src/services/supplierScraping/dhamechaRuntime.js';

function fixture(options = {}) {
  let clock = 0;
  const state = { connected: true, booted: true, app: true, authenticated: true, depot: true, collectorReady: true, ...options };
  const calls = [], launches = [], accesses = [];
  const files = {
    async access(file) { accesses.push(file); if (state.missing && file.endsWith(state.missing)) throw new Error('Absent'); },
    async mkdir() {},
    async open() { return { fd: 22, async close() {} }; },
  };
  const run = async (file, args) => {
    calls.push({ file, args });
    if (args[0] === '-c') {
      if (args[1].startsWith('import frida;')) {
        if (state.dependenciesMissing) throw new Error('Import failed');
        return { stdout: '' };
      }
      if (state.probeFailure) throw new Error('Probe failed');
      return { stdout: JSON.stringify({ authenticated: state.authenticated, validDepot: state.depot, validCoordinates: state.depot, collectorReady: state.collectorReady }) };
    }
    if (args[0] === 'devices') return { stdout: state.connected ? 'List of devices attached\nemulator-5554\tdevice\n' : 'List of devices attached\n' };
    const operation = args.slice(2).join(' ');
    if (!state.connected) throw new Error('Offline');
    if (operation === 'get-state') return { stdout: state.booted ? 'device\n' : 'offline\n' };
    if (operation === 'shell getprop sys.boot_completed') return { stdout: state.booted ? '1\n' : '' };
    if (operation === 'shell pidof com.dhamecha.security') {
      if (!state.app) throw new Error('Stopped');
      return { stdout: '4231\n' };
    }
    if (operation === 'shell cmd package resolve-activity --brief com.dhamecha.security') {
      return { stdout: state.notInstalled ? 'No activity found\n' : 'priority=0\ncom.dhamecha.security/.ui.activity.WelcomeActivity\n' };
    }
    if (operation.startsWith('shell am start')) { state.app = true; return { stdout: 'Status: ok' }; }
    throw new Error('Unexpected command');
  };
  const launch = (file, args, config) => {
    launches.push({ file, args, config });
    state.connected = true;
    state.booted = !state.neverBoot;
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const runtime = createDhamechaRuntime({ root: '/fixture/Golem', environment: { HOME: '/fixture/user' }, files, run, launch,
    wait: async ms => { clock += ms; }, now: () => clock, timeoutMs: 3000 });
  return { runtime, state, calls, launches, accesses };
}

test('routine readiness never attaches to the app or launches it', async () => {
  const f = fixture();
  assert.equal((await f.runtime.check()).code, 'RUNTIME_READY');
  assert.equal(f.calls.filter(c => c.args[0] === '-c').length, 1);
  assert.equal(f.launches.length, 0);
  const count = f.calls.length;
  await f.runtime.check();
  assert.equal(f.calls.length, count);
});

test('preparation is single-flight and preserves existing userdata when starting the saved AVD', async () => {
  const f = fixture({ connected: false, app: false });
  const first = f.runtime.prepare(), second = f.runtime.prepare();
  assert.equal(first, second);
  assert.equal((await first).code, 'SESSION_READY');
  assert.equal(f.launches.length, 1);
  const { args, config } = f.launches[0];
  assert.ok(args.includes('-no-snapshot-load'));
  assert.ok(args.includes('-no-snapshot-save'));
  assert.ok(!args.includes('-wipe-data'));
  assert.equal(args[args.indexOf('-avd') + 1], 'golem_dhamecha-analysis');
  assert.equal(config.detached, true);
  assert.ok(f.calls.some(c => c.args.includes('android.intent.category.LAUNCHER') && c.args.includes('com.dhamecha.security/.ui.activity.WelcomeActivity')));
  assert.ok(!f.calls.some(c => c.args.includes('install') || c.args.includes('clear')));
});

test('an existing offline transport is waited on rather than launched twice', async () => {
  const f = fixture({ booted: false });
  assert.equal((await f.runtime.prepare()).code, 'DEVICE_BOOT_TIMEOUT');
  assert.equal(f.launches.length, 0);
});

test('known missing dependencies and missing saved AVD are explicit prerequisites', async () => {
  const dependency = fixture({ dependenciesMissing: true });
  assert.equal((await dependency.runtime.prepare()).code, 'DEPENDENCIES_MISSING');
  assert.equal(dependency.launches.length, 0);
  const missingAvd = fixture({ connected: false, missing: '/config.ini' });
  assert.equal((await missingAvd.runtime.prepare()).code, 'EXISTING_AVD_MISSING');
  assert.equal(missingAvd.launches.length, 0);
});

test('running unauthenticated app requires login; no credentials are entered', async () => {
  const f = fixture({ authenticated: false });
  const result = await f.runtime.prepare();
  assert.equal(result.available, false);
  assert.equal(result.code, 'AUTH_REQUIRED');
  assert.match(result.prerequisite, /Croydon/);
  assert.equal(f.launches.length, 0);
  assert.ok(!f.calls.some(c => c.args.includes('input')));
  assert.ok(f.calls.some(c => c.args.includes('android.intent.category.LAUNCHER')), 'a live process must still open the actual launcher');
});

test('authenticated account with a different depot is rejected', async () => {
  assert.equal((await fixture({ depot: false }).runtime.prepare()).code, 'DEPOT_REQUIRED');
});

test('a saved token without the main product screen cannot queue a scrape', async () => {
  const result = await fixture({ collectorReady: false }).runtime.prepare();
  assert.equal(result.available, false);
  assert.equal(result.code, 'APP_NOT_READY');
});

test('probe failure is not reported as authenticated or as a confirmed login failure', async () => {
  const result = await fixture({ probeFailure: true }).runtime.prepare();
  assert.equal(result.available, false);
  assert.equal(result.code, 'SESSION_CHECK_FAILED');
});

test('missing installed app is not replaced', async () => {
  const f = fixture({ app: false, notInstalled: true });
  assert.equal((await f.runtime.prepare()).code, 'APP_NOT_INSTALLED');
  assert.ok(!f.calls.some(c => c.args.includes('install')));
});

test('missing Dhamecha tools report the exact repair instead of suggesting password changes',async()=>{
  for(const [missing,code] of [['/adb','ADB_MISSING'],['/scripts/golem-env','PYTHON_LAUNCHER_MISSING'],['/barcode_lookup.py','COLLECTOR_MISSING']]){
    const f=fixture({missing});const ready=await f.runtime.prepare();assert.equal(ready.code,code);assert.equal(f.launches.length,0);assert.equal(ready.available,false);
  }
});
