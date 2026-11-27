import { setTimeout as delay } from 'node:timers/promises';
import { gtin } from '../../src/services/productBarcodes.js';
import { createShopControlSession } from './shopControlSession.js';
import { requestError, responseError } from './shopControlHttp.js';

export const SHOPCONTROL_SUPPLIERS = ['dhamecha', 'united', 'bestway', 'booker', 'parfetts'];
const fail = (code, message) => Object.assign(new Error(message), { code });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const integer = value => /^\d+$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const pence = value => integer(value) > 0 && integer(value) <= 9999999999 ? integer(value) : null;
export const penceToPounds = value => {
  const amount = pence(value);
  return amount === null ? null : `${Math.floor(amount / 100)}.${String(amount % 100).padStart(2, '0')}`;
};

// Interpret only explicit counts; a bare size such as 750ml is not a case count.
export function explicitPackQuantity(value) {
  const pack = text(value === null || value === undefined ? null : String(value));
  if (!pack) return null;
  const normalized = pack.replaceAll('×', 'x').replace(/\s+CASE$/i, '').trim();
  const patterns = [/^(\d+)$/, /^(\d+)\s*[xX]\s*\d+(?:\.\d+)?\s*(?:ml|cl|l|g|kg|oz|litres?|liters?)$/i,
    /^\d+(?:\.\d+)?\s*(?:ml|cl|l|g|kg|oz|litres?|liters?)\s*[xX]\s*(\d+)$/i,
    /^(?:case|pack)\s*(?:of\s*)?(\d+)$/i, /^(\d+)\s*(?:pack|pk|case)$/i];
  for (const pattern of patterns) {
    const match = normalized.match(pattern);
    if (match) return integer(match[1]);
  }
  return null;
}

function normalizeRow(row, { barcode, supplier, branch }) {
  const reasons = [];
  if (!(text(row.name) ?? text(row.product_name))) reasons.push('MISSING_PRODUCT_NAME');
  if (!(text(row.sku) ?? text(row.supplier_sku) ?? (Number.isSafeInteger(row.sku) ? String(row.sku) : null))) reasons.push('MISSING_SUPPLIER_SKU');
  const returnedBarcode = typeof row.barcode === 'string' ? row.barcode : null;
  if (!returnedBarcode || gtin(returnedBarcode) !== gtin(barcode)) reasons.push('BARCODE_MISMATCH');
  if (row.supplier != null && String(row.supplier).trim().toLowerCase() !== supplier) reasons.push('SUPPLIER_MISMATCH');
  if (row.branch != null && branch != null && String(row.branch) !== String(branch)) reasons.push('BRANCH_MISMATCH');
  const quantity = integer(row.units_per_case);
  const packDescription = text(row.pack) ?? text(row.pack_description);
  const explicitQuantity = explicitPackQuantity(packDescription);
  if (!quantity || quantity > 100000) reasons.push('INVALID_CASE_QUANTITY');
  if (explicitQuantity != null && explicitQuantity !== quantity) reasons.push('CONFLICTING_PACK_QUANTITY');
  if (explicitQuantity == null && /\d\s*[x×]|[x×]\s*\d/i.test(packDescription || '')) reasons.push('AMBIGUOUS_PACK_DESCRIPTION');
  const casePence = pence(row.cost_pence), unitPence = pence(row.unit_cost_pence);
  if (casePence === null || unitPence === null) reasons.push('INVALID_PURCHASE_PRICE');
  // The API rounds the effective single-unit purchase cost to whole pence.
  if (casePence && unitPence && quantity && Math.abs(casePence / quantity - unitPence) > 1) reasons.push('INCONSISTENT_UNIT_CASE_PRICE');
  if (row.currency != null && !['GBP', '£'].includes(row.currency)) reasons.push('UNSUPPORTED_CURRENCY');
  return { reasons, quantity, casePence, unitPence, packDescription, row };
}

function extractRows(payload) {
  if (Array.isArray(payload)) return payload;
  if (!object(payload)) throw fail('INVALID_RESPONSE', 'ShopControl returned an unsupported response.');
  if (payload.ok === false || payload.success === false || payload.error) {
    const error = String(payload.error?.code ?? payload.error ?? '');
    if (/^(not_signed_in|unauthorized|unauthenticated|login_required|session_expired)$/i.test(error)) throw fail('AUTH_REQUIRED', 'ShopControl authentication is missing or expired.');
    if (/^(forbidden|access_denied|access_blocked)$/i.test(error)) throw fail('ACCESS_BLOCKED', 'ShopControl access is blocked.');
    if (/^(rate_limit(?:ed|_exceeded)?|too_many_requests)$/i.test(error)) throw fail('RATE_LIMITED', 'ShopControl requested a cooldown.');
    throw fail('API_ERROR', 'ShopControl reported an API error.');
  }
  if (typeof payload.barcode === 'string') return [payload];
  for (const key of ['products', 'items', 'results', 'data']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  throw fail('INVALID_RESPONSE', 'ShopControl returned an unsupported response envelope.');
}

export function normalizeShopControlResponse(payload, { barcode, supplier, branch = null, observedAt = new Date().toISOString() }) {
  if (!gtin(barcode)) throw fail('INVALID_BARCODE', 'A checksum-valid product barcode is required.');
  const rows = extractRows(payload);
  if (object(payload) && payload.supplier != null && String(payload.supplier).toLowerCase() !== supplier) {
    return { status: 'invalid', matched: false, reasons: ['SUPPLIER_MISMATCH'] };
  }
  if (object(payload) && payload.depot != null && branch != null && String(payload.depot) !== String(branch)) {
    return { status: 'invalid', matched: false, reasons: ['BRANCH_MISMATCH'] };
  }
  if (object(payload) && payload.count != null && integer(payload.count) !== rows.length) {
    throw fail('INCOMPLETE_RESPONSE', 'ShopControl result count does not match the returned product list.');
  }
  if (rows.some(row => !object(row))) throw fail('INVALID_RESPONSE', 'ShopControl returned a malformed product list.');
  const matches = rows.filter(row => typeof row.barcode === 'string' && gtin(row.barcode) === gtin(barcode));
  if (!matches.length) return rows.length
    ? { status: 'invalid', matched: false, reasons: ['NO_EXACT_BARCODE_MATCH'] }
    : { status: 'not_found' };
  const normalized = matches.map(row => normalizeRow(row, { barcode, supplier, branch }));
  const reasons = [...new Set(normalized.flatMap(item => item.reasons))];
  if (reasons.length) return { status: 'invalid', matched: true, reasons };
  const quantities = new Map();
  for (const item of normalized) {
    const old = quantities.get(item.quantity);
    if (old && (old.casePence !== item.casePence || old.unitPence !== item.unitPence)) {
      return { status: 'invalid', matched: true, reasons: ['CONFLICTING_QUANTITY_PRICES'] };
    }
    quantities.set(item.quantity, item);
  }
  const ordered = [...quantities.values()].sort((a, b) => a.quantity - b.quantity);
  const base = ordered[0], row = base.row;
  const quantitiesProvided = ordered.map(item => ({ quantity: item.quantity, price: penceToPounds(item.casePence), unitPrice: penceToPounds(item.unitPence) }));
  const stock = String(row.stock_status ?? row.stock ?? '').trim().toLowerCase();
  let outOfStock = null;
  if (typeof row.in_stock === 'boolean') outOfStock = !row.in_stock;
  else if (typeof row.out_of_stock === 'boolean') outOfStock = row.out_of_stock;
  else if (['out_of_stock', 'out of stock', 'unavailable'].includes(stock)) outOfStock = true;
  else if (['in_stock', 'in stock', 'available'].includes(stock)) outOfStock = false;
  else if (/^\d+ in stock$/.test(stock)) outOfStock = Number(stock.split(' ')[0]) === 0;
  const product = {
    barcode: gtin(barcode), supplier, branch: branch == null ? null : String(branch),
    name: text(row.name) ?? text(row.product_name), brand: text(row.brand),
    sku: text(row.sku) ?? text(row.supplier_sku) ?? (Number.isSafeInteger(row.sku) ? String(row.sku) : null),
    packDescription: base.packDescription, unitsPerCase: base.quantity,
    unitPrice: penceToPounds(base.unitPence), casePrice: penceToPounds(base.casePence),
    quantityPrices: quantitiesProvided.filter(item => item.quantity > 1),
    rsp: penceToPounds(row.rsp_pence), wasPrice: penceToPounds(row.was_pence),
    promotion: row.promo ?? row.promotion ?? row.promotion_details ?? null,
    outOfStock, image: text(row.image) ?? text(row.image_url),
    category: text(row.category), location: text(row.location), productUrl: text(row.product_url),
    observedAt, source: 'SHOPCONTROL',
    evidence: { rawPricing: ordered.map(item => ({ quantity: item.quantity, cost_pence: item.row.cost_pence, unit_cost_pence: item.row.unit_cost_pence,
      rsp_pence: item.row.rsp_pence ?? null, was_pence: item.row.was_pence ?? null,
      price2_pence: item.row.price2_pence ?? null, price3_pence: item.row.price3_pence ?? null })),
    rawPackaging: ordered.map(item => ({ pack: item.packDescription, units_per_case: item.quantity })), stock: row.stock ?? row.stock_status ?? null },
    warnings: ordered.some(item => item.row.price2_pence != null || item.row.price3_pence != null) ? ['ALTERNATE_PRICE_QUANTITY_UNSPECIFIED'] : [],
  };
  return { status: 'found', matched: true, product };
}

function setting(env, key, fallback, min, max) {
  const value = Number(env[key] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw fail('INVALID_CONFIG', `${key} must be an integer from ${min} to ${max}.`);
  return value;
}

export function createShopControlClient({ env = process.env, fetchImpl = globalThis.fetch, signal: defaultSignal, onRequest, onThrottle,
  sleep = (ms, signal) => delay(ms, undefined, { signal }), now = Date.now, sessionFactory = createShopControlSession } = {}) {
  let endpoint;
  try { endpoint = new URL(env.SHOPCONTROL_API_URL || 'https://shopcontrol.co.uk/tillpc/pricebook/api.php'); }
  catch { throw fail('INVALID_CONFIG', 'SHOPCONTROL_API_URL must be an HTTPS URL.'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw fail('INVALID_CONFIG', 'SHOPCONTROL_API_URL must use HTTPS without credentials, query parameters, or fragments.');
  }
  const branches = Object.fromEntries(SHOPCONTROL_SUPPLIERS.map(supplier => {
    const configured = env[`SHOPCONTROL_${supplier.toUpperCase()}_BRANCH`];
    const branch = configured == null || String(configured).trim() === ''
      ? (['dhamecha', 'parfetts'].includes(supplier) ? '2' : null) : String(configured).trim();
    if (branch !== null && !/^\d+$/.test(String(branch))) throw fail('INVALID_CONFIG', `Invalid branch ID for ${supplier}.`);
    return [supplier, branch === null ? null : String(branch)];
  }));
  const intervalMs = setting(env, 'PRICE_SYNC_REQUEST_INTERVAL_MS', 1000, 0, 3600000);
  const timeoutMs = setting(env, 'PRICE_SYNC_TIMEOUT_MS', 20000, 1, 300000);
  const retries = setting(env, 'PRICE_SYNC_RETRIES', 3, 0, 10);
  const cookie = env.SHOPCONTROL_COOKIE?.trim(), authorization = env.SHOPCONTROL_AUTHORIZATION?.trim();
  if ([cookie, authorization].some(value => value && /[\r\n]/.test(value))) throw fail('INVALID_CONFIG', 'ShopControl authentication headers must not contain newlines.');
  const headers = { Accept: 'application/json', ...(cookie && { Cookie: cookie }), ...(authorization && { Authorization: authorization }) };
  const session = !cookie && !authorization ? sessionFactory({ env, fetchImpl, timeoutMs, now }) : null;
  let nextStart = 0, interval = intervalMs, gate = Promise.resolve(), stopped;
  const client = { config: { baseUrl: endpoint.href, branches, intervalMs, timeoutMs, retries }, onRequest, onThrottle };
  // Serialize HTTP work through a single account-wide gate. This also prevents
  // queued workers sending stale cookies or racing past a newly received 429.
  const exclusive = async fn => {
    const previous = gate;
    let release;
    gate = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await fn(); } finally { release(); }
  };
  const waitForSlot = async (signal, supplier) => {
    while (nextStart > now()) {
      if (signal?.aborted) throw fail('INTERRUPTED', 'Price synchronization was interrupted.');
      if (nextStart - now() > 30000) await client.onThrottle?.({ supplier, reason: 'COOLDOWN', retryAfterMs: nextStart - now(), retryAt: new Date(nextStart).toISOString(), intervalMs: interval });
      await sleep(Math.min(nextStart - now(), 30000), signal);
    }
  };
  client.restoreThrottle = state => {
    if (Number.isFinite(Date.parse(state?.retryAt))) nextStart = Math.max(nextStart, Date.parse(state.retryAt));
    if (Number.isFinite(state?.intervalMs) && state.intervalMs > interval) interval = state.intervalMs;
  };
  client.fetchProduct = async ({ supplier, barcode, branch = branches[supplier], signal = defaultSignal }) => {
    if (!SHOPCONTROL_SUPPLIERS.includes(supplier)) throw fail('INVALID_SUPPLIER', 'Unsupported ShopControl supplier.');
    if (!gtin(barcode)) throw fail('INVALID_BARCODE', 'A checksum-valid product barcode is required.');
    if (branch != null && !/^\d+$/.test(String(branch))) throw fail('INVALID_BRANCH', 'Branch must be a numeric ID.');
    if (!cookie && !authorization && !session?.configured) throw fail('AUTH_REQUIRED', 'Configure SHOPCONTROL_USERNAME and SHOPCONTROL_PASSWORD, or an authorized SHOPCONTROL_COOKIE/SHOPCONTROL_AUTHORIZATION.');
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ a: 'pricebook', supplier, q: barcode, ...(branch == null ? {} : { branch: String(branch) }) }).toString();
    let refreshedSession = false;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const outcome = await exclusive(async () => {
        if (stopped) throw Object.assign(requestError(stopped.code, stopped.httpStatus, stopped.retryAfterMs), { deferred: true, retryAt: stopped.retryAt });
        let requestCookie;
        try {
          await waitForSlot(signal, supplier);
          if (signal?.aborted) throw fail('INTERRUPTED', 'Price synchronization was interrupted.');
          requestCookie = session ? await session.getCookie({ signal }) : cookie;
          const requestHeaders = { ...headers, ...(session && { Cookie: requestCookie }) };
          await client.onRequest?.({ supplier });
          nextStart = now() + interval;
          const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
          const response = await fetchImpl(url, { headers: requestHeaders, redirect: 'manual', signal: requestSignal });
          const body = await response.text();
          const httpError = responseError(response, body, now());
          if (httpError) throw httpError;
          session?.captureResponse?.(response, requestCookie);
          if (response.status >= 300 && response.status < 400) {
            const target = new URL(response.headers.get('location') || '/', endpoint);
            throw requestError(target.origin === endpoint.origin && target.pathname.startsWith('/login') ? 'AUTH_REQUIRED' : 'ACCESS_BLOCKED', response.status);
          }
          if (/^\s*</.test(body)) throw requestError(/name\s*=\s*["']password["']/i.test(body) ? 'AUTH_REQUIRED' : 'ACCESS_BLOCKED', response.status);
          let payload;
          try { payload = JSON.parse(body); }
          catch { throw fail('INVALID_RESPONSE', 'ShopControl did not return valid JSON.'); }
          return { result: normalizeShopControlResponse(payload, { barcode, supplier, branch }) };
        } catch (error) {
          if (signal?.aborted) throw fail('INTERRUPTED', 'Price synchronization was interrupted.');
          if (error.code === 'AUTH_REQUIRED' && session && requestCookie && !refreshedSession) {
            refreshedSession = true;
            session.clear(requestCookie);
            return { refresh: true };
          }
          const code = error.name === 'TimeoutError' || error.name === 'AbortError' ? 'REQUEST_TIMEOUT'
            : error instanceof TypeError ? 'NETWORK_ERROR' : error.code || 'API_REQUEST_FAILED';
          const retryable = ['RATE_LIMITED', 'API_UNAVAILABLE', 'REQUEST_TIMEOUT', 'NETWORK_ERROR'].includes(code);
          if (retryable) {
            if (code === 'RATE_LIMITED') interval = Math.max(interval, Math.min(60000, Math.max(1000, interval * 2)));
            const cooldown = Math.max(Number(error.retryAfterMs) || 0, Math.min(30000, 1000 * 2 ** attempt));
            nextStart = Math.max(nextStart, now() + cooldown);
            if (code === 'RATE_LIMITED' || error.retryAfterMs) await client.onThrottle?.({ supplier, reason: code, retryAfterMs: nextStart - now(), retryAt: new Date(nextStart).toISOString(), intervalMs: interval });
          }
          if (retryable && attempt < retries) return { retry: true };
          const safe = requestError(code, error.httpStatus, error.retryAfterMs);
          if (nextStart > now()) safe.retryAt = new Date(nextStart).toISOString();
          if (['AUTH_REQUIRED', 'ACCESS_BLOCKED', 'RATE_LIMITED'].includes(code)) stopped = safe;
          throw safe;
        }
      });
      if (outcome.result) return outcome.result;
      if (outcome.refresh) attempt--;
    }
  };
  return client;
}
