import crypto from 'node:crypto';

// This catalogue describes server routes, not a client-declared workflow header.
// Authorization still runs in each handler; recognition never grants access.
export function securityWorkflow(req = {}) {
  const path = String(req.originalUrl || req.path || '').split('?')[0];
  if (/\/admin\/security(?:\/|$)/.test(path)) return 'security-administration';
  if (/\/catalog\/sync\/?$/.test(path)) return 'authorized-bulk-selection';
  if (/\/(?:auth\/|login(?:\/|$)|register(?:\/|$))/.test(path)) return 'authentication';
  if (/\/(?:products\/barcode|getProductByBarcode)\//.test(path)) return 'barcode-lookup';
  if (/\/products\/[^/]+\/(?:compare|pack-options|price-tiers)$/.test(path)) return 'price-comparison';
  if (/\/(?:products\/search|filterProducts|productFilters)(?:\/|$)/.test(path)) return 'catalogue-search';
  if (/\/(?:getProductById|products)\/[^/]+\/?$/.test(path)) return 'product-lookup';
  if (/\/shop\/[^/]+\/product-ids$/.test(path)) return 'authorized-bulk-selection';
  if (/\/(?:products|lists|lowest-prices|promotions)(?:\/|$)/.test(path)) return 'catalogue-workflow';
  return 'application-workflow';
}

export function verifiedAccountRole(user) {
  if (!user) return 'Anonymous Visitor';
  if (user.userType === 'ADMIN') return 'Super Admin';
  if (user.userType === 'EMPLOYEE' && user.company?.role === 'MANAGER') return 'Company Admin';
  if (user.userType === 'EMPLOYEE') return 'Employee';
  return 'External Customer';
}

const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const addBounded = (set, value, max = 1024) => { if (value !== undefined && value !== null && set.size < max) set.add(String(value)); };
const signal = (code, weight, evidence, strong = false) => ({ code, weight, evidence, strong });
const lookupWorkflows = new Set(['barcode-lookup', 'product-lookup', 'price-comparison']);

// Pure, testable evaluation. Volume, IP changes, company membership and concurrent
// legitimate pages are never sufficient evidence of extraction or account abuse.
export function evaluateSecurityWindow(window, policy = {}) {
  const seconds = Math.max(60, (window.lastAt - window.startedAt) / 1000);
  const rate = Math.round(window.requests * 60 / seconds);
  const lookupRate = Math.round(window.lookups * 60 / seconds);
  const signals = [];
  if (lookupRate >= (policy.lookupRequestsPerMinute || 80)) signals.push(signal('ELEVATED_LOOKUP_RATE', 10, { perMinute: lookupRate, threshold: policy.lookupRequestsPerMinute || 80 }));
  const numeric = [...window.numericIdentifiers].map(BigInt).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  let consecutive = 0;
  for (let index = 1; index < numeric.length; index++) {
    const difference = numeric[index] - numeric[index - 1];
    if (difference > 0n && difference <= 10n) consecutive++;
  }
  // Sorted adjacency by itself describes a shop scanning a stocked shelf too.
  // Require predominantly ascending requests as well as adjacent identifiers.
  const sequential = consecutive >= (policy.sequentialLookupThreshold || 30)
    && consecutive / Math.max(1, numeric.length - 1) >= 0.8
    && window.ascendingIdentifiers / Math.max(1, window.numericTransitions) >= 0.8;
  const broadLookups = window.identifiers.size >= (policy.uniqueLookupThreshold || 80);
  if (sequential && broadLookups) signals.push(signal('SEQUENTIAL_IDENTIFIER_ENUMERATION', 30, { adjacentIdentifiers: consecutive, distinctLookups: window.identifiers.size }, true));
  if (window.lookupMisses >= 30 && window.lookupMisses / Math.max(1, window.lookups) >= 0.75 && broadLookups) signals.push(signal('PREDOMINANTLY_MISSING_IDENTIFIERS', 25, { missing: window.lookupMisses, lookups: window.lookups }, true));
  if (window.denials >= (policy.denialThreshold || 8) && window.deniedTargets.size >= 3) signals.push(signal('REPEATED_FORBIDDEN_TARGETS', 35, { denials: window.denials, distinctTargets: window.deniedTargets.size }, true));
  if (window.invalidPagination >= (policy.denialThreshold || 8)) signals.push(signal('REPEATED_INVALID_PAGINATION', 25, { rejectedAttempts: window.invalidPagination }, true));
  if (window.authenticationFailures >= 10) signals.push(signal('REPEATED_AUTHENTICATION_FAILURES', 30, { failedAttempts: window.authenticationFailures }, true));
  if (window.unknownRoutes >= 20 && window.unknownTargets.size >= 10) signals.push(signal('UNDOCUMENTED_ROUTE_PROBING', 25, { attempts: window.unknownRoutes, distinctPaths: window.unknownTargets.size }, true));
  const intervals = window.lookupIntervals || [];
  const mean = intervals.length ? intervals.reduce((sum, value) => sum + value, 0) / intervals.length : 0;
  const variation = mean ? Math.sqrt(intervals.reduce((sum, value) => sum + (value - mean) ** 2, 0) / intervals.length) / mean : 1;
  if (broadLookups && intervals.length >= 30 && mean > 0 && mean <= 200 && variation < 0.06) {
    signals.push(signal('MACHINE_PACED_LOOKUPS', 25, { sampleIntervals: intervals.length, averageIntervalMs: Math.round(mean), variation: Math.round(variation * 1000) / 1000 }));
  }
  // A large successful catalogue response is a measurement, never a risk signal.
  // Successful enumeration alone is ambiguous: administrators review it, and
  // permanent enforcement requires confirmed incidents in securityIncidents.
  if (broadLookups && sequential && lookupRate >= (policy.lookupRequestsPerMinute || 80)) signals.push(signal('SUSTAINED_ENUMERATION', 15, { uniqueLookups: window.identifiers.size, lookupRate }));
  const riskScore = Math.min(100, signals.reduce((total, item) => total + item.weight, 0));
  const strong = signals.filter(item => item.strong).length;
  const threshold = policy.riskObserveThreshold || 25;
  const meaningful = riskScore >= threshold && (signals.length >= 2 || window.authenticationFailures >= 10 || window.denials >= 20 || window.unknownRoutes >= 40 || window.invalidPagination >= 20);
  const category = window.authenticationFailures >= 10 && window.lookups === 0 ? 'authentication'
    : signals.some(item => item.code === 'REPEATED_FORBIDDEN_TARGETS') ? 'authorization'
      : sequential || signals.some(item => item.code === 'MACHINE_PACED_LOOKUPS') ? 'scraping' : 'authorization';
  return {
    meaningful, verified: meaningful && strong >= 2, riskScore,
    severity: riskScore >= (policy.riskCriticalThreshold || 85) ? 'critical' : riskScore >= (policy.riskHighThreshold || 70) ? 'high' : riskScore >= (policy.riskInvestigateThreshold || 50) ? 'medium' : 'low',
    category, rule: category === 'scraping' ? 'CONTEXTUAL_ENUMERATION' : category === 'authentication' ? 'REPEATED_AUTHENTICATION_FAILURES' : 'CONTEXTUAL_ACCESS_ABUSE',
    reason: signals.map(item => item.code.toLowerCase().replaceAll('_', ' ')).join('; '), signals,
    evidence: {
      requestCount: window.requests, lookupCount: window.lookups, uniqueRecords: window.products.size,
      uniqueLookups: window.identifiers.size, uniquePrices: window.prices.size, estimatedBytes: window.bytes,
      perMinute: rate, windowSeconds: seconds, endpoints: [...window.endpoints], workflows: [...window.workflows],
      role: window.role, successfulRequests: window.successful, deniedRequests: window.denials,
      uniqueRecordsCapped: window.products.size >= 1024, uniqueLookupsCapped: window.identifiers.size >= 1024,
      missingLookupCount: window.lookupMisses, sessionCount: window.sessions.size,
      authenticationOutcome: window.authenticationFailures ? 'failed' : 'verified',
      accessOutcome: window.denials ? 'partially_denied' : 'allowed',
    },
  };
}

export class SecurityObservationStore {
  constructor({ now = () => Date.now(), maxSubjects = 1000 } = {}) { this.now = now; this.maxSubjects = maxSubjects; this.windows = new Map(); this.evictions = 0; }
  observe(context, observation, policy = {}) {
    const subject = context.subjectKey || context.ipHash;
    if (!subject) return null;
    const at = this.now(), duration = (policy.detectionWindowSeconds || 300) * 1000;
    let window = this.windows.get(subject);
    if (!window || at - window.startedAt >= duration) {
      if (this.windows.size >= this.maxSubjects && !this.windows.has(subject)) { this.windows.delete(this.windows.keys().next().value); this.evictions++; }
      window = { startedAt: at, lastAt: at, requests: 0, successful: 0, lookups: 0, lookupMisses: 0, denials: 0, invalidPagination: 0, authenticationFailures: 0, unknownRoutes: 0, bytes: 0,
        products: new Set(), prices: new Set(), identifiers: new Set(), numericIdentifiers: new Set(), deniedTargets: new Set(), unknownTargets: new Set(), endpoints: new Set(), workflows: new Set(), sessions: new Set(), role: context.accountRole || 'Anonymous Visitor', lastEmittedAt: null, emittedScore: -1, emittedRequests: 0, emittedBytes: 0,
        numericTransitions: 0, ascendingIdentifiers: 0, previousNumeric: null, previousLookupAt: null, lookupIntervals: [] };
      this.windows.set(subject, window);
    }
    window.lastAt = at; window.requests++; window.bytes += Math.max(0, observation.bytes || 0);
    const success = observation.status >= 200 && observation.status < 400;
    if (success) window.successful++;
    const lookup = lookupWorkflows.has(observation.workflow);
    if (lookup) {
      window.lookups++;
      if (observation.status === 404) window.lookupMisses++;
      if (observation.identifier) {
        addBounded(window.identifiers, digest(observation.identifier));
        if (/^\d{1,18}$/.test(observation.identifier)) {
          const numeric = BigInt(observation.identifier);
          // Exact retries do not establish enumeration transitions.
          if (window.previousNumeric !== null && numeric !== window.previousNumeric) {
            window.numericTransitions++;
            if (numeric > window.previousNumeric && numeric - window.previousNumeric <= 10n) window.ascendingIdentifiers++;
          }
          window.previousNumeric = numeric;
          addBounded(window.numericIdentifiers, observation.identifier, 512);
        }
      }
      if (window.previousLookupAt !== null && at > window.previousLookupAt) {
        window.lookupIntervals.push(at - window.previousLookupAt);
        if (window.lookupIntervals.length > 64) window.lookupIntervals.shift();
      }
      window.previousLookupAt = at;
    }
    if (observation.status === 403 && !observation.expectedDenial) { window.denials++; addBounded(window.deniedTargets, observation.targetHash || context.endpoint, 100); }
    if (observation.invalidPagination && observation.status === 400) window.invalidPagination++;
    if (observation.authenticationFailure) window.authenticationFailures++;
    if (observation.status === 404 && observation.unknownRoute) { window.unknownRoutes++; addBounded(window.unknownTargets, observation.targetHash || context.endpoint, 100); }
    for (const value of observation.products || []) addBounded(window.products, digest(value));
    for (const value of observation.prices || []) addBounded(window.prices, digest(value));
    addBounded(window.endpoints, context.endpoint, 20); addBounded(window.workflows, observation.workflow, 10); addBounded(window.sessions, context.sessionHash, 20);
    const result = evaluateSecurityWindow(window, policy);
    // One persisted candidate per account per minute; later snapshots update the
    // same grouped incident. Retries and 100s of responses cannot become strikes.
    if (!result.meaningful || (window.lastEmittedAt !== null && at - window.lastEmittedAt < 60000)) return null;
    const requestCount = window.requests - window.emittedRequests, responseBytes = window.bytes - window.emittedBytes;
    window.lastEmittedAt = at; window.emittedScore = result.riskScore; window.emittedRequests = window.requests; window.emittedBytes = window.bytes;
    return { ...result, observedAt: new Date(at).toISOString(), observedStartedAt: new Date(window.startedAt).toISOString(), requestCount, responseBytes, uniqueRecords: window.products.size, endpoints: [...window.endpoints], candidateKey: crypto.randomUUID(), action: 'observed', context };
  }
  prune() { const before = this.now() - 3600000; for (const [key, value] of this.windows) if (value.lastAt < before) this.windows.delete(key); }
}
