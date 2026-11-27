import { securityDb, pruneSecurityEvents } from './securityProtection.js';
import { pruneSecurityIncidentData } from './securityIncidents.js';

export const securityRetentionStatus = { running: false, lastSuccessAt: null, lastFailureAt: null, failures: 0, lastDeleted: 0 };
let active;
export async function runSecurityRetention(db = securityDb) {
  if (active) return active;
  active = (async () => {
    try {
      let deleted = 0;
      // Bound each run and each statement. Startup and subsequent ticks continue
      // unfinished cleanup; UI expiry filters do not depend on cleanup finishing.
      for (let batch = 0; batch < 100; batch++) {
        const events = await pruneSecurityEvents(db);
        const incidents = await pruneSecurityIncidentData(db);
        const count = events.count + Object.values(incidents).reduce((sum, n) => sum + n, 0);
        deleted += count;
        if (!count) break;
      }
      securityRetentionStatus.lastSuccessAt = new Date().toISOString();
      securityRetentionStatus.lastDeleted = deleted;
      return { deleted };
    } catch (error) {
      securityRetentionStatus.failures++;
      securityRetentionStatus.lastFailureAt = new Date().toISOString();
      console.error('Security retention failed; will retry', { code: error.code || 'RETENTION_FAILED' });
      return { failed: true };
    } finally { active = null; }
  })();
  return active;
}
export function startSecurityRetention({ db = securityDb, intervalMs = 3600000 } = {}) {
  securityRetentionStatus.running = true;
  void runSecurityRetention(db);
  const timer = setInterval(() => { void runSecurityRetention(db); }, intervalMs);
  timer.unref();
  return async () => { clearInterval(timer); securityRetentionStatus.running = false; await active; };
}
