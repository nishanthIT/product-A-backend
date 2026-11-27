import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workerScript = path.join(backend, 'scripts/supplierScrapeWorker.js');

export const supplierScrapingWorkerStatus = {
  enabled: false, state: 'stopped', pid: null, restarts: 0,
  lastStartedAt: null, lastExitAt: null,
};

export function supplierScrapingWorkerEnabled(env = process.env) {
  const configured = env.SUPPLIER_SCRAPING_WORKER_ENABLED?.trim().toLowerCase();
  if (configured) return configured === 'true';
  return env.NODE_ENV !== 'production';
}

// The API supervises a separate process: scraping never runs in a request or
// browser lifetime. Database leases continue to protect jobs when another
// independently deployed worker is present.
export function createSupplierScrapingSupervisor({
  env = process.env, forkWorker = fork, schedule = setTimeout, cancel = clearTimeout,
  restartDelayMs = 5000, status = {},
} = {}) {
  Object.assign(status, {
    enabled: supplierScrapingWorkerEnabled(env), state: 'stopped', pid: null,
    restarts: 0, lastStartedAt: null, lastExitAt: null,
  });
  let child = null, restartTimer = null, stopping = false, started = false;
  let exitPromise = Promise.resolve(), stopPromise;

  function launch() {
    if (stopping) return;
    status.state = 'starting';
    let resolveExit;
    exitPromise = new Promise(resolve => { resolveExit = resolve; });
    let finished = false, spawned = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      child = null;
      status.pid = null;
      status.lastExitAt = new Date().toISOString();
      resolveExit();
      if (stopping) { status.state = 'stopped'; return; }
      status.state = 'restarting';
      restartTimer = schedule(() => {
        restartTimer = null;
        if (stopping) return;
        status.restarts += 1;
        launch();
      }, restartDelayMs);
      restartTimer.unref?.();
    };
    try {
      child = forkWorker(workerScript, [], {
        cwd: backend, env: { ...env }, execArgv: [],
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      child.once('spawn', () => {
        spawned = true;
        if (finished || stopping) return;
        status.state = 'running';
        status.pid = child.pid ?? null;
        status.lastStartedAt = new Date().toISOString();
      });
      child.once('exit', finish);
      // After spawn, an error can mean a failed signal rather than an exited
      // process. Do not launch a duplicate until exit confirms it has stopped.
      child.on('error', () => { if (!spawned) finish(); });
    } catch { finish(); }
  }

  function start() {
    if (started) return stop;
    started = true;
    if (!status.enabled) status.state = 'disabled';
    else launch();
    return stop;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    if (restartTimer) { cancel(restartTimer); restartTimer = null; }
    if (!child) { status.state = status.enabled ? 'stopped' : 'disabled'; return stopPromise = Promise.resolve(); }
    status.state = 'stopping';
    // SIGTERM tells runWorker to checkpoint active scrapes and drain its work.
    // Never force-kill the worker while its scraper may be saving a checkpoint.
    stopPromise = exitPromise;
    try { child.kill('SIGTERM'); } catch { /* exit/error still settles the drain */ }
    return stopPromise;
  }

  return { start, stop, status };
}

let supervisor;
export function startSupplierScrapingSupervisor() {
  supervisor ||= createSupplierScrapingSupervisor({ status: supplierScrapingWorkerStatus });
  return supervisor.start();
}
