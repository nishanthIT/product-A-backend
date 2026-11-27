import { resetDatabase, getPrisma, seedBase, startApp } from './harness.js';
import { aggregateSecurityIncident } from '../../src/services/securityIncidents.js';
import { startSecurityAnalysisWorker } from '../../src/services/securityAnalysisWorker.js';
if (process.env.PAYMI_BROWSER_FIXTURE !== '1') throw new Error('Explicit local browser fixture opt-in required');
await resetDatabase();
const db = await getPrisma(), seed = await seedBase(db), app = await startApp();
const incident = await aggregateSecurityIncident({ subjectKey: `CUSTOMER:${seed.a.owner.id}`, username: 'Local test shop', userType: 'CUSTOMER', accountRole: 'External Customer', endpoint: '/api/products/barcode/:barcode', sourceIp: '8.8.8.8' }, {
  category: 'scraping', rule: 'CONTEXTUAL_ENUMERATION', reason: 'Local test evidence: sequential barcode lookups with repeated missing records.', severity: 'high', riskScore: 80, verified: true, requestCount: 90, uniqueRecords: 80, responseBytes: 200000,
  signals: [{ code: 'SEQUENTIAL_IDENTIFIER_ENUMERATION', weight: 30, evidence: { distinctLookups: 90 } }, { code: 'PREDOMINANTLY_MISSING_IDENTIFIERS', weight: 25, evidence: { missing: 80 } }, { code: 'MACHINE_PACED_LOOKUPS', weight: 25, evidence: { averageIntervalMs: 100 } }],
}, db);
const stop = startSecurityAnalysisWorker({ db });
console.log(JSON.stringify({ origin: app.origin, incidentId: incident.id, adminEmail: 'admin@company.test', password: seed.password }));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await stop(); await app.close(); await db.$disconnect(); process.exit(0); });
