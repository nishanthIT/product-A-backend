// Keep server response bodies, credentials and redirect query strings out of errors.
export const requestError = (code, status, retryAfterMs = 0) => Object.assign(
  new Error(`ShopControl request could not complete (${code}).`),
  { code, ...(status && { httpStatus: status }), retryAfterMs },
);

export function retryAfterMs(response, now = Date.now()) {
  const value = response.headers.get('retry-after');
  if (!value) return 0;
  const milliseconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 0;
}

export function responseError(response, body = '', now = Date.now()) {
  const status = response.status;
  let payload;
  try { payload = JSON.parse(body); } catch { /* HTML can be a login or access-block page. */ }
  const code = String(payload?.error?.code ?? payload?.error ?? '').toLowerCase();
  const retry = retryAfterMs(response, now);
  if (status === 429 || /^(rate_limit(?:ed|_exceeded)?|too_many_requests)$/.test(code)) return requestError('RATE_LIMITED', status, retry);
  if (status >= 500) return requestError('API_UNAVAILABLE', status, retry);
  if (status === 401 || /^(not_signed_in|unauthorized|unauthenticated|session_expired|login_required)$/.test(code)) return requestError('AUTH_REQUIRED', status);
  if (status === 403 || /^(forbidden|access_denied|access_blocked)$/.test(code)) return requestError('ACCESS_BLOCKED', status, retry);
  if (status >= 400) return requestError('API_HTTP_ERROR', status, retry);
  return null;
}
