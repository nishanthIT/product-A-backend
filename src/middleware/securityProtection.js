import {
  activeSecurityRestriction, hasSecurityException, securityPolicy, securityDb, securityHash,
  subjectKeyOf, securityContext,
} from '../services/securityProtection.js';
import { securityCapacity } from '../services/securityCapacity.js';
import { securityWorkflow } from '../services/securityDetection.js';
import { observeSecurityActivity } from '../services/securityAnalysisWorker.js';
import { readSessionToken } from '../services/sessionSecurity.js';

const isUploadRequest = req => req.method !== 'GET' && (/upload|attachment/i.test(String(req.originalUrl || req.path || '').split('?')[0]) || /^multipart\/form-data(?:;|$)/i.test(req.headers?.['content-type'] || ''));
// Only these server-owned routes receive background capacity. A query/header
// cannot move an interactive product or pricing request into this allowance.
const isCatalogSync = req => {
  const path = String(req.originalUrl || req.path || '').split('?')[0];
  return (req.method === 'GET' && /^\/api\/catalog\/sync\/?$/i.test(path))
    || (req.method === 'POST' && /^\/api\/catalog\/usage\/?$/i.test(path));
};

export function securityScope(req) {
  const url = String(req.originalUrl || req.path || '').split('?')[0];
  if (/\/admin\/security(?:\/|$)/.test(url)) return 'account';
  if (/\/auth\//.test(url)) return 'auth';
  if (/\/catalog(?:\/|$)/.test(url)) return 'catalogue';
  // These aliases return the same product/pricing records as /lists. Content
  // type must never let a caller turn a protected data route into an upload.
  if (/(?:products?|filterProducts|productFilters|getProduct|lowest-prices|price-tiers|price-reports|pack-options|bundle-offers|check-cart-offers|promotions|\/lists(?:\/|$)|\/list-items?(?:-updates)?(?:\/|$)|\/shop\/(?:all-lists|(?:employee-)?copy-list)(?:\/|$))/i.test(url)) return 'catalogue';
  if (isUploadRequest(req)) return 'upload';
  return 'account';
}

export function extractProtectedResources(payload) {
  const products = new Set(), prices = new Set(); let visited = 0;
  const visit = (value, key = '', productContext = null, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 12 || visited++ > 30000) return;
    if (Array.isArray(value)) { for (const item of value) { if (key === 'productIds' && typeof item === 'string') products.add(item); else visit(item, key, productContext, depth + 1); } return; }
    const product = typeof value.productId === 'string' ? value.productId
      : typeof value.id === 'string' && (typeof value.title === 'string' || typeof value.barcode === 'string') ? value.id : productContext;
    if (product) products.add(product);
    if (typeof value.productAtShopId === 'string') prices.add(value.productAtShopId);
    if (product && typeof value.shopId === 'string' && ['price','unitPrice','lowestPrice','offerPrice','effectivePrice'].some(field => field in value)) prices.add(`${product}:${value.shopId}`);
    const nestedProduct = value.product?.id || product;
    for (const [field, child] of Object.entries(value)) visit(child, field, nestedProduct, depth + 1);
  };
  visit(payload);
  return { products: [...products], prices: [...prices], exceededTraversal: visited > 30000 };
}

const unavailable = res => res.status(503).json({ error: 'Security verification is temporarily unavailable. Please try again.' });
export function sendSecurityRestriction(res, restriction) {
  if (restriction.until) res.set('Retry-After', String(Math.max(1, Math.ceil((+new Date(restriction.until) - Date.now()) / 1000))));
  return res.status(403).json({ error: 'Access is temporarily restricted. Contact support@paymi.co.uk for review.', code: 'TEMPORARILY_RESTRICTED', supportEmail: 'support@paymi.co.uk' });
}
const expectedDenials = new Set(['SHOP_FEATURE_DISABLED', 'SHOP_MEMBERSHIP_REQUIRED', 'SUPERMARKET_REVIEW_REQUIRED', 'ACCOUNT_DELETION_PENDING', 'ACCOUNT_SECURITY_BLOCKED', 'SECURITY_ACTIVITY_LIMITED', 'TEMPORARILY_RESTRICTED', 'SECURITY_REAUTH_REQUIRED']);

function observeResponse(req, res, policy, db) {
  if (req.securityObservationInstalled) return;
  req.securityObservationInstalled = true;
  const workflow = securityWorkflow(req);
  const originalJson = res.json.bind(res);
  let payloadSize = 0, resources = { products: [], prices: [] }, responseCode;
  res.json = payload => {
    if (res.headersSent || res.writableEnded) return res;
    responseCode = payload?.code;
    if (res.statusCode < 400) {
      payloadSize = Buffer.byteLength(JSON.stringify(payload));
      if (payloadSize > policy.maximumResponseBytes) {
        // A server-generated oversized result is an availability constraint, not
        // an accusation of scraping. Its handler must paginate the result.
        res.status(413); return originalJson({ error: 'Requested result is too large. Narrow your query.', code: 'RESULT_TOO_LARGE' });
      }
      if (securityScope(req) === 'catalogue') resources = extractProtectedResources(payload);
    }
    return originalJson(payload);
  };
  res.once('finish', () => {
    const context = securityContext(req);
    const identifier = req.params?.barcode || req.params?.productId || (['barcode-lookup','product-lookup','price-comparison'].includes(workflow) ? req.params?.id : null);
    const page = req.query?.page;
    const invalidPagination = page !== undefined && (!/^\d+$/.test(String(page)) || +page < 1 || +page > policy.bulkPageAllowance);
    const observation = {
      workflow, status: req.securityAuthorizationDenied ? 403 : res.statusCode, bytes: payloadSize,
      products: resources.products, prices: resources.prices, identifier: identifier && String(identifier),
      expectedDenial: expectedDenials.has(responseCode), invalidPagination,
      targetHash: securityHash(String(req.originalUrl || req.path || '').split('?')[0]),
    };
    // Process aggregate measurements after delivery; no write on normal success.
    setImmediate(() => observeSecurityActivity(context, observation, policy, db));
  });
}

export function createSecurityProtection({ db = securityDb, budgets = securityCapacity } = {}) {
  return async (req, res, next) => {
    if (req.securityProtected) return next();
    req.securityProtected = true;
    const subject = subjectKeyOf(req.user);
    if (!subject) return res.status(401).json({ error: 'Authentication required' });
    const scope = securityScope(req);
    const upload = scope === 'upload' || (scope === 'catalogue' && isUploadRequest(req));
    let release;
    try {
      const { getAccountSecurityState } = await import('../services/securityIncidents.js');
      const [restriction, policy, state, uploadRestriction, exempt, uploadException] = await Promise.all([
        activeSecurityRestriction(req, scope, [], db), req.securityPolicy || securityPolicy(db),
        scope === 'catalogue' ? getAccountSecurityState(subject, db) : null,
        upload && scope !== 'upload' ? activeSecurityRestriction(req, 'upload', [], db) : null,
        scope !== 'account' ? hasSecurityException(req, scope, db) : false,
        upload && scope !== 'upload' ? hasSecurityException(req, 'upload', db) : false,
      ]);
      if (restriction) return sendSecurityRestriction(res, restriction);
      if (uploadRestriction) return sendSecurityRestriction(res, uploadRestriction);
      if (state?.blockedAt) return res.status(403).json({ error: 'Protected product and pricing access is restricted pending administrator review. Contact support@paymi.co.uk.', code: 'ACCOUNT_SECURITY_BLOCKED', supportEmail: 'support@paymi.co.uk' });
      if (state?.restrictedUntil && +new Date(state.restrictedUntil) > Date.now()) {
        res.set('Retry-After', String(Math.ceil((+new Date(state.restrictedUntil) - Date.now()) / 1000)));
        return res.status(429).json({ error: 'Protected data access is temporarily limited. Review your account security warning or contact support@paymi.co.uk.', code: 'SECURITY_ACTIVITY_LIMITED' });
      }
      const uploadExempt = upload && (scope === 'upload' ? exempt : uploadException);
      const companyCatalogue = req.user.userType === 'ADMIN' || (req.user.company?.permissions || []).some(permission => ['catalog.read','catalog.write','shops.manage'].includes(permission));
      const multiplier = companyCatalogue ? policy.companyCatalogueMultiplier : 1;
      const token = readSessionToken(req);
      const syncing = isCatalogSync(req);
      const syncLimit = Math.min(policy.accountRequestsPerMinute, policy.sessionRequestsPerMinute, policy.catalogueRequestsPerMinute) * multiplier;
      const checks = [
        budgets.consume(subject, syncing ? 'catalog-sync-requests' : 'account-requests', { limit: syncing ? syncLimit : policy.accountRequestsPerMinute * multiplier }),
        ...(req.securityIpChecked === req.ip ? [] : [budgets.consume(`ip:${req.ip}`, 'ip-requests', { limit: policy.ipRequestsPerMinute })]),
        ...(token ? [budgets.consume(`session:${securityHash(token)}`, syncing ? 'catalog-sync-requests' : 'session-requests', { limit: syncing ? syncLimit : policy.sessionRequestsPerMinute * multiplier })] : []),
        ...(upload && !uploadExempt ? [budgets.consume(subject, 'upload-requests', { seconds: 3600, limit: policy.uploadRequestsPerHour })] : []),
        ...(scope === 'catalogue' && !syncing && !exempt ? [budgets.consume(subject, 'catalogue-requests', { limit: policy.catalogueRequestsPerMinute * multiplier })] : []),
      ];
      const deny = quota => {
        res.set('Retry-After', String(quota.retryAfter || 30));
        return res.status(429).json({ error: 'This activity is busy. Please wait briefly and retry.', code: 'ACTIVITY_RATE_LIMITED' });
      };
      const violation = (await Promise.all(checks)).find(result => !result.allowed);
      if (violation) return deny(violation);
      // Share the same global lease counter, but let downloads occupy at most
      // N-1 slots, leaving capacity for a scan on another connection/device.
      release = await budgets.lease(subject, syncing ? Math.max(1, policy.concurrentRequests - 1) : policy.concurrentRequests, policy.requestTimeoutSeconds + 5);
      if (!release) return deny({ retryAfter: 5 });
      const releaseSafely = () => { release?.().catch(() => console.error('Security concurrency lease release failed; lease expires automatically')); };
      res.once('finish', releaseSafely); res.once('close', releaseSafely);
      res.set('Cache-Control', 'private, no-store');
      observeResponse(req, res, policy, db);
      const send = res.json.bind(res);
      const timer = setTimeout(() => { if (!res.headersSent && !res.writableEnded) { res.status(503); send({ error: 'Request timed out. Please try again.' }); } }, policy.requestTimeoutSeconds * 1000);
      timer.unref(); res.once('finish', () => clearTimeout(timer)); res.once('close', () => clearTimeout(timer));
      return next();
    } catch {
      await release?.().catch(() => {});
      console.error('Request security verification failed');
      return unavailable(res);
    }
  };
}
export const protectAuthenticatedRequest = createSecurityProtection();

export function createPublicApiProtection({ db = securityDb, budgets = securityCapacity } = {}) {
  return async (req, res, next) => {
    const url = String(req.originalUrl || req.path || '').split('?')[0];
    if (url === '/api/health') return next();
    try {
      const scope = securityScope(req);
      const [restriction, policy] = await Promise.all([activeSecurityRestriction(req, scope, [], db), securityPolicy(db)]);
      if (restriction) return sendSecurityRestriction(res, restriction);
      const quota = await budgets.consume(`ip:${req.ip}`, 'ip-requests', { limit: policy.ipRequestsPerMinute });
      if (!quota.allowed) { res.set('Retry-After', String(quota.retryAfter)); return res.status(429).json({ error: 'Too many requests. Please try again later.' }); }
      req.securityIpChecked = req.ip; req.securityPolicy = policy;
      next();
    } catch { console.error('Public API security verification failed'); return unavailable(res); }
  };
}
export const publicApiProtection = createPublicApiProtection();

export function securityResponseObserver(req, res, next) {
  res.once('finish', () => {
    if (req.securityObservationInstalled || req.securityDenialRecorded) return;
    const route = typeof req.route?.path === 'string';
    if (!req.securityInvalidPagination && ![401,403,404].includes(res.statusCode)) return;
    if (res.statusCode === 401 && !req.securityAuthenticationFailure) return;
    if (res.statusCode === 404 && route && !req.securityAuthorizationDenied) return;
    const context = securityContext(req);
    const observation = { workflow: securityWorkflow(req), status: req.securityAuthorizationDenied ? 403 : res.statusCode,
      authenticationFailure: !!req.securityAuthenticationFailure, unknownRoute: res.statusCode === 404 && !route,
      invalidPagination: !!req.securityInvalidPagination,
      targetHash: securityHash(String(req.originalUrl || req.path || '').split('?')[0]),
    };
    setImmediate(() => observeSecurityActivity(context, observation, req.securityPolicy || {}, securityDb));
  });
  next();
}
