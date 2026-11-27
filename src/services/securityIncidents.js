import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { publicClientAddress } from './clientNetwork.js';
import { emitSecurityIncident, evictCatalogueSubscriptions } from './realtime.js';
import {
  securityDb, securityPolicy, securityHash, safeSecurityEvidence, securityAdminAudit,
  resetSecurityBudgets, validSecuritySubject, SECURITY_CATEGORIES, SECURITY_SEVERITIES,
} from './securityProtection.js';

export const INCIDENT_STATUSES = Object.freeze(['OPEN', 'INVESTIGATING', 'CONFIRMED', 'LEGITIMATE', 'FALSE_POSITIVE', 'RESOLVED']);
export const INCIDENT_ACTIONS = Object.freeze(['investigate', 'legitimate', 'false_positive', 'confirm', 'warn', 'block', 'resolve', 'note']);
export const SECURITY_RETENTION_DAYS = 10;
const DAY = 86400000;
const accountSubject = value => validSecuritySubject(value) && /^(CUSTOMER|EMPLOYEE):/.test(value);
const txRun = (db, fn) => typeof db.$transaction === 'function' ? db.$transaction(fn, { timeout: 15000 }) : fn(db);
const integer = (n, max = 2147483647) => Math.min(max, Math.max(0, Math.floor(Number(n) || 0)));
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const clean = value => JSON.parse(JSON.stringify(safeSecurityEvidence(value) || {}));
const lockSubject = (tx, subject) => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`security-state:${subject || 'anonymous'}`}, 0))::text`;
const accountRole = context => ['Super Admin', 'Company Admin', 'Employee', 'External Customer', 'Anonymous Visitor'].includes(context.accountRole)
  ? context.accountRole : ({ ADMIN: 'Super Admin', EMPLOYEE: 'Employee', CUSTOMER: 'External Customer' }[context.userType] || 'Anonymous Visitor');
const stateCreate = incident => ({ subjectKey: incident.subjectKey, username: incident.username, accountRole: incident.accountRole, warningIncidentIds: [] });
const minimalEvidence = incident => ({ incidentId: incident.id, rule: incident.rule, category: incident.category, confirmedBy: incident.confirmedBy, firstSeenAt: new Date(incident.firstSeenAt).toISOString(), reason: incident.reason });
const warningReset = { warningCount: 0, warningIncidentIds: [], warningRule: null, warningExpiresAt: null, lastWarningAt: null, lastWarningIncidentId: null, acknowledgedAt: null, restrictedUntil: null };
const requireExistingAccount = async (tx, subject) => {
  if (!accountSubject(subject)) fail(409, 'This incident does not identify a restrictable account.');
  const model = subject.startsWith('CUSTOMER:') ? 'customer' : 'empolyee';
  if (!await tx[model].findUnique({ where: { id: Number(subject.split(':')[1]) }, select: { id: true } })) fail(404, 'Account no longer exists.');
};
const decision = async (tx, incident, action, automatic, values = {}) => {
  const history = [...(Array.isArray(incident.decisions) ? incident.decisions : []), { action, at: new Date().toISOString(), automatic, ...values }].slice(-20);
  await tx.securityIncident.update({ where: { id: incident.id }, data: { decisions: history, ...(automatic && { automaticActionCount: { increment: 1 } }) } });
};

export function accountSecurityView(state) {
  const active = state?.warningExpiresAt && +new Date(state.warningExpiresAt) > Date.now();
  return {
    blocked: !!state?.blockedAt,
    reason: state?.blockedAt ? 'Protected product and pricing access requires administrator review. Contact support@paymi.co.uk to request a review.' : null,
    warningCount: active ? state.warningCount : 0,
    warningId: active ? state.lastWarningIncidentId : null,
    warningMessage: active ? 'Repeated unusual access to protected product data was detected. Stop automated extraction and contact support if this is part of your normal work.' : null,
    warningAcknowledged: active ? !!state.acknowledgedAt : false,
    restrictedUntil: state?.restrictedUntil && +new Date(state.restrictedUntil) > Date.now() ? state.restrictedUntil : null,
    supportPath: '/support',
  };
}

export async function getAccountSecurityState(subjectKey, db = securityDb) {
  if (!subjectKey) return null;
  return db.securityAccountState.findUnique({ where: { subjectKey } });
}

async function enforceCatalogueSubscriptions(subjectKey, db) {
  if (!accountSubject(subjectKey)) return;
  let state;
  try { state = await getAccountSecurityState(subjectKey, db); }
  catch (error) {
    // The enforcement transaction has already committed. A failed follow-up
    // read must not leave a now-blocked account subscribed indefinitely; the
    // durable candidate may already be marked processed and will not retry.
    try { await evictCatalogueSubscriptions(subjectKey); }
    finally { throw error; } // Preserve worker/API failure reporting.
  }
  if (state?.blockedAt || (state?.restrictedUntil && +state.restrictedUntil > Date.now())) await evictCatalogueSubscriptions(subjectKey);
}

export async function acknowledgeSecurityWarning(subjectKey, warningId, db = securityDb) {
  if (!accountSubject(subjectKey) || typeof warningId !== 'string' || warningId.length > 100) fail(400, 'Invalid warning acknowledgment.');
  return txRun(db, async tx => {
    await lockSubject(tx, subjectKey);
    const state = await getAccountSecurityState(subjectKey, tx);
    if (!state || state.lastWarningIncidentId !== warningId || !state.warningExpiresAt || +state.warningExpiresAt <= Date.now()) fail(404, 'This warning is no longer active.');
    if (state.acknowledgedAt) return accountSecurityView(state);
    return accountSecurityView(await tx.securityAccountState.update({ where: { subjectKey }, data: { acknowledgedAt: new Date() } }));
  });
}

// Called only with independent, verified signals; observation volume never produces a warning.
// Permanent automatic escalation additionally requires human confirmation and proof
// that the previous warning was acknowledged before this distinct incident began.
async function progressiveDecision(tx, incident, policy, { manualWarning = false } = {}) {
  if (!accountSubject(incident.subjectKey) || !incident.verified || incident.warningIssuedAt || (!manualWarning && policy.enforcementMode < 1)) return null;
  if (Array.isArray(incident.decisions) && incident.decisions.some(item => item.action === 'BLOCKED_PENDING_REVIEW')) return null;
  const saved = await getAccountSecurityState(incident.subjectKey, tx);
  if (saved?.blockedAt) return saved;
  await requireExistingAccount(tx, incident.subjectKey);
  const active = saved?.warningExpiresAt && +saved.warningExpiresAt > Date.now();
  const prior = active ? saved : null;
  const count = prior?.warningCount || 0;
  const received = !!prior?.acknowledgedAt && +prior.acknowledgedAt < +incident.firstSeenAt && prior.warningRule === incident.rule;
  if (count && !received && !manualWarning) return saved;
  const limit = policy.warningLimit || 3;
  const now = new Date();
  if (count >= limit - 1) {
    if (policy.enforcementMode !== 2 || !incident.confirmedBy || !received || manualWarning) return saved;
    // Every warning used for an indefinite decision must have reviewed evidence.
    // Expired/missing telemetry never becomes permission to auto-block.
    const reviewed = await tx.securityIncident.count({ where: { id: { in: prior.warningIncidentIds }, verified: true, confirmedBy: { not: null }, status: 'CONFIRMED' } });
    if (reviewed !== count) return saved;
    await decision(tx, incident, 'BLOCKED_PENDING_REVIEW', true, { warningCount: count });
    return tx.securityAccountState.upsert({
      where: { subjectKey: incident.subjectKey },
      create: { ...stateCreate(incident), blockedAt: now, blockSource: 'automatic', blockReason: incident.reason, blockIncidentId: incident.id, blockEvidence: minimalEvidence(incident) },
      update: { blockedAt: now, blockSource: 'automatic', blockReason: incident.reason, blockIncidentId: incident.id, blockEvidence: minimalEvidence(incident) },
    });
  }
  const ids = [...new Set([...(Array.isArray(prior?.warningIncidentIds) ? prior.warningIncidentIds : []), incident.id])];
  const data = {
    warningCount: ids.length, warningIncidentIds: ids, warningRule: incident.rule,
    warningExpiresAt: new Date(Date.now() + (policy.warningPeriodDays || 10) * DAY),
    lastWarningAt: now, lastWarningIncidentId: incident.id, acknowledgedAt: null,
    restrictedUntil: ids.length >= 2 && policy.enforcementMode === 2 ? new Date(Date.now() + (policy.temporaryRestrictionSeconds || 900) * 1000) : null,
  };
  await tx.securityIncident.update({ where: { id: incident.id }, data: { warningIssuedAt: now } });
  await decision(tx, incident, data.restrictedUntil ? 'WARNING_AND_TEMPORARY_LIMIT' : 'WARNING', !manualWarning, { warningCount: ids.length });
  return tx.securityAccountState.upsert({ where: { subjectKey: incident.subjectKey }, create: { ...stateCreate(incident), ...data }, update: { username: incident.username, accountRole: incident.accountRole, ...data } });
}

function candidateDetails(input) {
  return {
    observedAt: Number.isFinite(Date.parse(input.observedAt)) ? new Date(input.observedAt).toISOString() : new Date().toISOString(),
    observedStartedAt: Number.isFinite(Date.parse(input.observedStartedAt)) ? new Date(input.observedStartedAt).toISOString() : new Date().toISOString(),
    category: SECURITY_CATEGORIES.includes(input.category) ? input.category : 'authorization',
    severity: SECURITY_SEVERITIES.includes(input.severity) ? input.severity : 'medium',
    rule: String(input.rule || 'SECURITY_OBSERVATION').slice(0, 80), reason: String(input.reason || 'Security observation requires review').slice(0, 500),
    riskScore: integer(input.riskScore, 100), evidence: clean(input.evidence || {}), signals: clean(input.signals || input.evidence?.signals || []),
    endpoints: Array.isArray(input.endpoints) ? input.endpoints.slice(0, 20).map(value => String(value).split('?')[0].slice(0, 240)) : [],
    verified: input.verified === true, action: String(input.action || 'observed').slice(0, 60),
    restrictionId: typeof input.restrictionId === 'string' ? input.restrictionId.slice(0, 100) : null,
    requestCount: integer(input.requestCount ?? input.evidence?.requestCount ?? 1), uniqueRecords: integer(input.uniqueRecords ?? input.evidence?.uniqueRecords),
    responseBytes: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number(input.responseBytes ?? input.evidence?.responseBytes) || 0)),
    ...(validSecuritySubject(input.subjectKey) && { subjectKey: input.subjectKey }),
  };
}

export async function aggregateSecurityIncident(context, input, db = securityDb) {
  const details = candidateDetails(input);
  const subjectKey = details.subjectKey || (validSecuritySubject(context.subjectKey) ? context.subjectKey : null);
  const now = new Date();
  const observedAt = new Date(Math.min(+now, +new Date(details.observedAt)));
  const firstSeenAt = new Date(Math.min(+observedAt, +new Date(details.observedStartedAt)));
  if (+observedAt <= +now - SECURITY_RETENTION_DAYS * DAY) return null;
  const policy = await securityPolicy(db);
  // Anonymous grouping uses a one-way network/identity fingerprint, never groups
  // different authenticated users merely because they share an office connection.
  const groupingKey = securityHash(`${subjectKey || context.ipHash || 'unknown'}:${details.category}:${details.rule}`);
  const result = await txRun(db, async tx => {
    await lockSubject(tx, subjectKey || groupingKey);
    // Anchor the window on the first meaningful observation. A burst spanning a
    // wall-clock bucket boundary is still one incident, including across workers.
    const current = await tx.securityIncident.findFirst({ where: { groupingKey, firstSeenAt: { gt: new Date(+firstSeenAt - (policy.incidentGroupingSeconds || 1800) * 1000), lte: observedAt } }, orderBy: { firstSeenAt: 'desc' } });
    const dedupeKey = current?.dedupeKey || crypto.randomUUID();
    const dismissed = current && ['FALSE_POSITIVE', 'LEGITIMATE', 'RESOLVED'].includes(current.status);
    const endpoints = [...new Set([...(current?.endpoints || []), ...details.endpoints, ...(context.endpoint ? [context.endpoint] : [])])].slice(0, 20);
    const data = {
      lastSeenAt: new Date(Math.max(+observedAt, current ? +current.lastSeenAt : 0)),
      requestCount: integer((current?.requestCount || 0) + details.requestCount),
      uniqueRecords: Math.max(current?.uniqueRecords || 0, details.uniqueRecords),
      responseBytes: Math.min(Number.MAX_SAFE_INTEGER, (current?.responseBytes || 0) + details.responseBytes),
      riskScore: dismissed ? 0 : Math.max(current?.riskScore || 0, details.riskScore),
      severity: dismissed ? 'low' : SECURITY_SEVERITIES[Math.max(SECURITY_SEVERITIES.indexOf(current?.severity), SECURITY_SEVERITIES.indexOf(details.severity))], endpoints,
      signals: current && current.riskScore > details.riskScore ? current.signals : details.signals,
      evidence: current && current.riskScore > details.riskScore ? current.evidence : details.evidence,
      verified: dismissed ? false : !!current?.verified || details.verified,
    };
    const incident = await tx.securityIncident.upsert({
      where: { dedupeKey }, update: data,
      create: {
        dedupeKey, groupingKey, subjectKey, username: context.username || null, userType: context.userType || null, accountRole: accountRole(context), decisions: [],
        category: details.category, rule: details.rule, reason: details.reason, firstSeenAt,
        telemetryExpiresAt: new Date(+firstSeenAt + SECURITY_RETENTION_DAYS * DAY), ...data,
      },
    });
    const event = {
      subjectKey, userId: context.userId || null, userType: context.userType || null, username: context.username || null,
      shopId: context.shopId || null, sourceIp: publicClientAddress(context.sourceIp), ipHash: context.ipHash || null, sessionHash: context.sessionHash || null,
      endpoint: String(context.endpoint || endpoints[0] || '').slice(0, 240), method: String(context.method || '').slice(0, 10), userAgent: String(context.userAgent || '').slice(0, 400),
      category: details.category, severity: data.severity, rule: details.rule, reason: details.reason, action: details.action,
      evidence: { ...data.evidence, signals: data.signals, requestCount: data.requestCount, uniqueRecords: data.uniqueRecords, responseBytes: data.responseBytes }, riskScore: data.riskScore,
      restrictionId: details.restrictionId,
    };
    await tx.securityEvent.upsert({ where: { id: incident.id }, create: { id: incident.id, createdAt: firstSeenAt, ...event }, update: event });
    if (!dismissed) await progressiveDecision(tx, incident, policy);
    return { ...await tx.securityIncident.findUnique({ where: { id: incident.id } }), createdAt: incident.firstSeenAt, restrictionId: details.restrictionId };
  });
  // The worker passes a transaction client and evicts only after its outer commit.
  if (typeof db.$transaction === 'function') await enforceCatalogueSubscriptions(subjectKey, db);
  return result;
}

export async function enqueueSecurityCandidate(context, details, db = securityDb) {
  const safe = candidateDetails(details);
  const id = securityHash(details.candidateKey || `${context.subjectKey || context.ipHash}:${safe.rule}:${Math.floor(Date.now() / 30000)}`);
  // Preserve only allowlisted context; callers must never enqueue the Request object.
  const fields = ['subjectKey', 'userId', 'userType', 'username', 'shopId', 'sourceIp', 'ipHash', 'sessionHash', 'endpoint', 'method', 'userAgent', 'accountRole'];
  const safeContext = Object.fromEntries(fields.filter(key => context[key] !== undefined).map(key => [key, context[key]]));
  return db.securityCandidate.upsert({ where: { id }, create: { id, context: safeContext, details: safe }, update: {}, select: { id: true, processedAt: true } });
}

export const securityCandidateStatus = { lastRunAt: null, lastSuccessAt: null, lastFailureAt: null, failures: 0, processed: 0, expired: 0 };
export async function processSecurityCandidates({ db = securityDb, limit = 25 } = {}) {
  securityCandidateStatus.lastRunAt = new Date().toISOString();
  let processed = 0;
  for (let index = 0; index < Math.min(100, limit); index++) {
    let id;
    try {
      const found = await txRun(db, async tx => {
        const rows = await tx.$queryRaw`SELECT id FROM "SecurityCandidate" WHERE "processedAt" IS NULL AND "nextAttemptAt" <= NOW() AND "createdAt" > NOW() - INTERVAL '10 days' ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return false;
        id = rows[0].id;
        const candidate = await tx.securityCandidate.findUnique({ where: { id } });
        const incident = await aggregateSecurityIncident(candidate.context, candidate.details, tx);
        await tx.securityCandidate.update({ where: { id }, data: { processedAt: new Date(), lastError: null, attempts: { increment: 1 }, context: {}, details: {} } });
        return incident || true;
      });
      if (!found) break;
      if (found.subjectKey) await enforceCatalogueSubscriptions(found.subjectKey, db);
      if (found.id && SECURITY_SEVERITIES.indexOf(found.severity) >= (await securityPolicy(db)).alertMinimumSeverity) emitSecurityIncident(found);
      processed++;
    } catch (error) {
      securityCandidateStatus.failures++;
      securityCandidateStatus.lastFailureAt = new Date().toISOString();
      if (id) await db.securityCandidate.update({ where: { id }, data: { attempts: { increment: 1 }, nextAttemptAt: new Date(Date.now() + 60000), lastError: String(error.code || 'SECURITY_PROCESSING_FAILED').slice(0, 80) } }).catch(() => {});
      throw error;
    }
  }
  securityCandidateStatus.lastSuccessAt = new Date().toISOString();
  securityCandidateStatus.processed += processed;
  return { processed };
}

export async function reviewSecurityIncident(req, incidentId, action, note, db = securityDb) {
  if (req.user?.userType !== 'ADMIN') fail(403, 'Administrator access required.');
  if (!INCIDENT_ACTIONS.includes(action) || typeof note !== 'string' || note.trim().length < 5 || note.length > 1000) fail(400, 'A review action and reason of 5–1000 characters are required.');
  const reviewed = await txRun(db, async tx => {
    const initial = await tx.securityIncident.findUnique({ where: { id: incidentId } });
    if (!initial) fail(404, 'Incident not found.');
    await lockSubject(tx, initial.subjectKey || initial.dedupeKey);
    const incident = await tx.securityIncident.findUnique({ where: { id: incidentId } });
    if (['warn', 'block', 'confirm'].includes(action) && ['LEGITIMATE', 'FALSE_POSITIVE', 'RESOLVED'].includes(incident.status)) fail(409, 'Reopen this incident for investigation before applying enforcement.');
    const now = new Date();
    let data = {};
    if (action === 'investigate') data = { status: 'INVESTIGATING', closedAt: null };
    if (action === 'confirm') data = { status: 'CONFIRMED', verified: true, confirmedBy: req.user.id, closedAt: null };
    if (action === 'resolve') data = { status: 'RESOLVED', closedAt: now };
    if (['legitimate', 'false_positive'].includes(action)) {
      data = { status: action === 'legitimate' ? 'LEGITIMATE' : 'FALSE_POSITIVE', riskScore: 0, verified: false, closedAt: now };
      if (incident.subjectKey) {
        const state = await getAccountSecurityState(incident.subjectKey, tx);
        if (state) {
          const ids = (Array.isArray(state.warningIncidentIds) ? state.warningIncidentIds : []).filter(id => id !== incident.id);
          await tx.securityAccountState.update({ where: { subjectKey: incident.subjectKey }, data: ids.length ? { warningIncidentIds: ids, warningCount: ids.length, ...(state.lastWarningIncidentId === incident.id && { lastWarningIncidentId: ids.at(-1), acknowledgedAt: null }), restrictedUntil: null } : warningReset });
        }
      }
    }
    const updated = Object.keys(data).length ? await tx.securityIncident.update({ where: { id: incident.id }, data }) : incident;
    if (['warn', 'confirm'].includes(action)) {
      if (action === 'warn' && !updated.verified) fail(409, 'Confirm the evidence before issuing a warning.');
      await progressiveDecision(tx, updated, await securityPolicy(tx), { manualWarning: action === 'warn' });
    }
    if (action === 'block') {
      if (!accountSubject(updated.subjectKey) || !updated.confirmedBy) fail(409, 'Confirm an account incident before blocking protected data access.');
      await requireExistingAccount(tx, updated.subjectKey);
      await tx.securityAccountState.upsert({ where: { subjectKey: updated.subjectKey }, create: { ...stateCreate(updated), blockedAt: now, blockSource: 'manual', blockReason: note.trim(), blockIncidentId: updated.id, blockEvidence: minimalEvidence(updated) }, update: { blockedAt: now, blockSource: 'manual', blockReason: note.trim(), blockIncidentId: updated.id, blockEvidence: minimalEvidence(updated) } });
      await decision(tx, updated, 'BLOCKED_PENDING_REVIEW', false);
    }
    await securityAdminAudit(tx, req, `INCIDENT_${action.toUpperCase()}`, note, { incidentId: incident.id, subjectKey: incident.subjectKey });
    return tx.securityIncident.findUnique({ where: { id: incident.id } });
  });
  if (typeof db.$transaction === 'function') await enforceCatalogueSubscriptions(reviewed.subjectKey, db);
  return reviewed;
}

export async function unblockSecurityAccount(req, subjectKey, { reason = 'Administrator reviewed and restored access.', resetWarnings = false } = {}, db = securityDb) {
  if (req.user?.userType !== 'ADMIN') fail(403, 'Administrator access required.');
  if (!accountSubject(subjectKey) || typeof resetWarnings !== 'boolean' || typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 1000) fail(400, 'Invalid account review.');
  return txRun(db, async tx => {
    await lockSubject(tx, subjectKey);
    const state = await getAccountSecurityState(subjectKey, tx);
    if (!state) fail(404, 'Account security state not found.');
    const updated = await tx.securityAccountState.update({ where: { subjectKey }, data: { blockedAt: null, blockSource: null, blockReason: null, blockIncidentId: null, blockEvidence: Prisma.DbNull, restrictedUntil: null, ...(resetWarnings && warningReset) } });
    // Lift historical automatic catalogue restrictions too; manual account and
    // authentication protections retain their own explicit review lifecycle.
    await tx.securityRestriction.updateMany({ where: { subjectKey, scope: 'catalogue', source: 'automatic', liftedAt: null }, data: { liftedAt: new Date() } });
    await resetSecurityBudgets(tx, subjectKey);
    await securityAdminAudit(tx, req, 'ACCOUNT_UNBLOCKED', reason, { subjectKey, resetWarnings, previousBlockIncidentId: state.blockIncidentId });
    return updated;
  });
}

export async function resetAccountSecurityWarnings(req, subjectKey, reason, db = securityDb) {
  if (req.user?.userType !== 'ADMIN') fail(403, 'Administrator access required.');
  if (!accountSubject(subjectKey) || typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 1000) fail(400, 'Invalid warning reset.');
  return txRun(db, async tx => {
    await lockSubject(tx, subjectKey);
    const state = await getAccountSecurityState(subjectKey, tx);
    if (!state) fail(404, 'Account security state not found.');
    await securityAdminAudit(tx, req, 'WARNINGS_RESET', reason, { subjectKey, previousWarningCount: state.warningCount });
    return tx.securityAccountState.update({ where: { subjectKey }, data: warningReset });
  });
}

export function visibleIncidentWhere(now = new Date()) {
  return { OR: [{ telemetryExpiresAt: { gt: now } }, { status: { in: ['INVESTIGATING', 'CONFIRMED'] } }] };
}

// Retryable, bounded cleanup. Active case summaries and permanent account blocks
// survive; raw network/request evidence always expires after ten days.
export async function pruneSecurityIncidentData(db = securityDb, { now = new Date(), batchSize = 500 } = {}) {
  const limit = Math.min(1000, Math.max(1, integer(batchSize)));
  const before = new Date(+now - SECURITY_RETENTION_DAYS * DAY);
  const activeExpired = { telemetryExpiresAt: { lte: now }, telemetryPurgedAt: null, status: { in: ['INVESTIGATING', 'CONFIRMED'] } };
  const expired = await db.securityIncident.findMany({ where: activeExpired, orderBy: { telemetryExpiresAt: 'asc' }, take: limit, select: { id: true } });
  const scrubbed = expired.length ? await db.securityIncident.updateMany({ where: { ...activeExpired, id: { in: expired.map(row => row.id) } }, data: { evidence: {}, signals: [], endpoints: [], requestCount: 0, uniqueRecords: 0, responseBytes: 0, telemetryPurgedAt: now } }) : { count: 0 };
  const inactiveExpired = { telemetryExpiresAt: { lte: now }, status: { notIn: ['INVESTIGATING', 'CONFIRMED'] } };
  const old = await db.securityIncident.findMany({ where: inactiveExpired, orderBy: { telemetryExpiresAt: 'asc' }, take: limit, select: { id: true } });
  const removed = old.length ? await db.securityIncident.deleteMany({ where: { ...inactiveExpired, id: { in: old.map(row => row.id) } } }) : { count: 0 };
  // A stalled worker is not an exception to privacy retention. Keep an observable
  // failure marker for ten more days, with no retained request/network payload.
  const unprocessedWhere = { processedAt: null, createdAt: { lte: before } };
  const unprocessed = await db.securityCandidate.findMany({ where: unprocessedWhere, orderBy: { createdAt: 'asc' }, take: limit, select: { id: true } });
  const abandoned = unprocessed.length ? await db.securityCandidate.updateMany({ where: { ...unprocessedWhere, id: { in: unprocessed.map(row => row.id) } }, data: { context: {}, details: {}, processedAt: now, lastError: 'EXPIRED_UNPROCESSED_TELEMETRY' } }) : { count: 0 };
  if (abandoned.count) {
    securityCandidateStatus.expired += abandoned.count;
    console.error('Security candidates exceeded retention before processing; telemetry purged', { count: abandoned.count });
  }
  const candidateExpired = { processedAt: { lte: before }, createdAt: { lte: before } };
  const candidates = await db.securityCandidate.findMany({ where: candidateExpired, orderBy: { createdAt: 'asc' }, take: limit, select: { id: true } });
  const candidateDeleted = candidates.length ? await db.securityCandidate.deleteMany({ where: { ...candidateExpired, id: { in: candidates.map(row => row.id) } } }) : { count: 0 };
  // Inactive warning-only state has no value after its appeal window. Audit entries
  // and active block metadata remain separately retained.
  const inactiveState = { blockedAt: null, OR: [{ warningExpiresAt: { lt: new Date(+now - 30 * DAY) } }, { warningExpiresAt: null, updatedAt: { lt: new Date(+now - 30 * DAY) } }] };
  const states = await db.securityAccountState.findMany({ where: inactiveState, take: limit, select: { subjectKey: true } });
  const stateDeleted = states.length ? await db.securityAccountState.deleteMany({ where: { ...inactiveState, subjectKey: { in: states.map(row => row.subjectKey) } } }) : { count: 0 };
  return { scrubbed: scrubbed.count, incidentsDeleted: removed.count, candidatesDeleted: candidateDeleted.count, statesDeleted: stateDeleted.count, candidatesExpired: abandoned.count };
}
