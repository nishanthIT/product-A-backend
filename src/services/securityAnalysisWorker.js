import { createHash, randomUUID } from 'node:crypto';
import { SecurityObservationStore } from './securityDetection.js';

const defaultDependencies = async () => {
  const persistence = await import('./securityIncidents.js');
  const { securityDb } = await import('./securityProtection.js');
  return { ...persistence, db: securityDb };
};

// One worker per API process drains durable jobs left by previous processes.
// PostgreSQL's SKIP LOCKED claim prevents duplicate processing across replicas.
export function createSecurityAnalysisWorker({ now = () => Date.now(), dependencies = defaultDependencies, maxPending = 1000, log = console.error } = {}) {
  const observations = new SecurityObservationStore({ now });
  const pending = new Map(), activity = new Map(), activityWritten = new Map(), writes = new Set();
  const health = { running: false, lastSuccessAt: null, lastFailureAt: null, failures: 0, lastError: null, overflowCandidates: 0 };
  let scheduled = false, runningTask = null, interval, configuredDb;
  const failed = error => {
    health.failures++; health.lastFailureAt = new Date(now()).toISOString();
    health.lastError = String(error?.code || 'SECURITY_WORKER_FAILED').slice(0, 80);
    log('Security analysis persistence unavailable; retry required', { code: health.lastError, pending: pending.size });
  };
  const track = promise => { writes.add(promise); promise.finally(() => writes.delete(promise)).catch(() => {}); return promise; };

  async function queue(context, details, db) {
    // Never merge candidate keys: an uncertain successful commit must be retried
    // with exactly the same immutable payload and idempotency key.
    const key = details.candidateKey || randomUUID();
    const entry = { context, details: { ...details, candidateKey: key }, db };
    try {
      const service = await dependencies();
      await service.enqueueSecurityCandidate(entry.context, entry.details, db || configuredDb || service.db);
      health.lastSuccessAt = new Date(now()).toISOString();
    } catch (error) {
      if (pending.size < maxPending || pending.has(key)) pending.set(key, entry);
      else {
        health.overflowCandidates++;
        log('SECURITY_CANDIDATE_BUFFER_FULL: candidate could not be retained; operator intervention required', { candidateKey: key });
      }
      failed(error);
    }
    schedule();
  }

  function observe(context, observation, policy, db) {
    if (observation.status >= 200 && observation.status < 400 && context.subjectKey && /^(ADMIN|CUSTOMER|EMPLOYEE):/.test(context.subjectKey)) {
      const at = now(), last = activityWritten.get(context.subjectKey);
      if (last === undefined || at - last >= 300000) {
        // One small heartbeat per active account every five minutes, not a
        // telemetry row per request. Raw paths/product data are never stored.
        if (activity.size < 5000 || activity.has(context.subjectKey)) activity.set(context.subjectKey, { at, db });
        schedule();
      }
    }
    const candidate = observations.observe(context, observation, policy);
    if (candidate) {
      const { context: _context, ...details } = candidate;
      void track(queue(context, details, db));
    }
    return candidate;
  }

  async function run({ db = configuredDb, limit = 25 } = {}) {
    if (runningTask) return runningTask;
    runningTask = (async () => {
      try {
        const service = await dependencies();
        const database = db || service.db;
        for (const [key, entry] of [...pending.entries()].slice(0, limit)) {
          await service.enqueueSecurityCandidate(entry.context, entry.details, entry.db || database);
          if (pending.get(key) === entry) pending.delete(key);
        }
        const result = await service.processSecurityCandidates({ db: database, limit });
        for (const [subjectKey, entry] of [...activity.entries()].slice(0, 100)) {
          const key = createHash('sha256').update(`security-active-account:${subjectKey}`).digest('hex');
          const data = { type: 'security-active-account', value: { subjectKey, lastSeenAt: entry.at }, revision: randomUUID(), expiresAt: new Date(entry.at + 86400000) };
          await (entry.db || database).cacheEntry.upsert({ where: { key }, create: { key, ...data }, update: data });
          if (activity.get(subjectKey) === entry) activity.delete(subjectKey);
          activityWritten.set(subjectKey, entry.at);
        }
        for (const [key, at] of activityWritten) if (now() - at > 3600000) activityWritten.delete(key);
        health.lastSuccessAt = new Date(now()).toISOString(); health.lastError = null;
        observations.prune();
        return result;
      } catch (error) { failed(error); return { failed: true }; }
      finally { runningTask = null; }
    })();
    return runningTask;
  }

  function schedule() {
    if (scheduled || !health.running) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; if (health.running) void run(); });
  }
  function start({ db, intervalMs = 5000 } = {}) {
    if (interval) return stop;
    configuredDb = db; health.running = true;
    interval = setInterval(() => { void run(); }, Math.max(100, intervalMs)); interval.unref();
    void run();
    return stop;
  }
  async function stop() {
    clearInterval(interval); interval = null; health.running = false;
    await Promise.allSettled([...writes]);
    await runningTask;
    // The next startup drains successfully persisted candidates. Failure of the
    // bounded final flush remains visible in health and operational logs.
    await run({ limit: Math.max(25, Math.min(100, pending.size)) });
  }
  return {
    queue: (context, details, db) => track(queue(context, details, db)), observe, run, start, stop,
    health: () => ({ ...health, pendingCandidates: pending.size, pendingActivity: activity.size, observedSubjects: observations.windows.size, observationEvictions: observations.evictions }),
  };
}

const worker = createSecurityAnalysisWorker();
export const queueSecurityCandidate = worker.queue;
export const observeSecurityActivity = worker.observe;
export const runSecurityAnalysisOnce = worker.run;
export const startSecurityAnalysisWorker = worker.start;
export const stopSecurityAnalysisWorker = worker.stop;
export const securityWorkerHealth = worker.health;
