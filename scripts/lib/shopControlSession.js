import { requestError, responseError } from './shopControlHttp.js';
const authenticationError = () => requestError('AUTH_REQUIRED');

function collectCookies(cookies, response) {
  for (const value of response.headers.getSetCookie()) {
    const [pair, ...attributes] = value.split(';');
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index), content = pair.slice(index + 1);
    if (!content || attributes.some(item => /^\s*max-age=0\s*$/i.test(item))) cookies.delete(name);
    else cookies.set(name, content);
  }
}
const serialize = cookies => [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');

// Follow the existing authorized login form and same-origin handoff. Session
// cookies remain in memory and are refreshed only after a real auth failure.
export function createShopControlSession({ env = process.env, fetchImpl = fetch, timeoutMs = 20000, now = Date.now } = {}) {
  const username = env.SHOPCONTROL_USERNAME?.trim();
  const password = env.SHOPCONTROL_PASSWORD;
  const origin = new URL(env.SHOPCONTROL_API_URL || 'https://shopcontrol.co.uk/tillpc/pricebook/api.php').origin;
  if (origin !== 'https://shopcontrol.co.uk' && (username || password)) {
    throw Object.assign(new Error('Password sign-in is restricted to https://shopcontrol.co.uk. Use an explicit session header for another endpoint.'), { code: 'CONFIG_REQUIRED' });
  }
  let pending, cookie = '', cookies = new Map();
  return {
    configured: Boolean(username && password),
    clear(staleCookie) {
      // An old in-flight response must not invalidate a newer session.
      if (staleCookie === undefined || staleCookie === cookie) { cookie = ''; cookies = new Map(); }
    },
    captureResponse(response, requestCookie) {
      if (requestCookie !== cookie) return;
      collectCookies(cookies, response);
      cookie = serialize(cookies);
    },
    async getCookie({ signal } = {}) {
      if (cookie) return cookie;
      if (!username || !password) throw authenticationError();
      if (pending) return pending;
      pending = (async () => {
        const nextCookies = new Map();
        const requestSignal = () => signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        const request = async (url, init = {}) => {
          const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: requestSignal() });
          collectCookies(nextCookies, response);
          const body = await response.text();
          const error = responseError(response, body, now());
          if (error) throw error;
          return response;
        };
        try {
          const initial = await request(`${origin}/login/`);
          if (!initial.ok) throw authenticationError();
          const response = await request(`${origin}/login/`, {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: serialize(nextCookies) },
            body: new URLSearchParams({ do: 'login', username, password }).toString(),
          });
          const location = response.headers.get('location');
          let target = location ? new URL(location, origin) : null;
          if (![302, 303].includes(response.status) || !target || target.origin !== origin || target.pathname.startsWith('/login') || !nextCookies.size) throw authenticationError();
          let completed = false;
          for (let redirects = 0; redirects < 5; redirects++) {
            const landing = await request(target, { headers: { cookie: serialize(nextCookies) } });
            const next = landing.headers.get('location');
            if (next && [301, 302, 303, 307, 308].includes(landing.status)) {
              target = new URL(next, target);
              if (target.origin !== origin || target.pathname.startsWith('/login')) throw authenticationError();
              continue;
            }
            if (landing.ok) { completed = true; break; }
            throw authenticationError();
          }
          if (!completed) throw authenticationError();
          cookies = nextCookies;
          cookie = serialize(cookies);
          return cookie;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (error.name === 'TimeoutError' || error.name === 'AbortError') throw requestError('REQUEST_TIMEOUT');
          if (error instanceof TypeError) throw requestError('NETWORK_ERROR');
          if (['AUTH_REQUIRED', 'RATE_LIMITED', 'API_UNAVAILABLE', 'ACCESS_BLOCKED', 'API_HTTP_ERROR'].includes(error.code)) throw error;
          throw authenticationError();
        }
      })();
      try { return await pending; } finally { pending = null; }
    },
  };
}
