import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import { failure } from './core.js';

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const supplierDirectory = (key, environment = process.env) => ({
  BESTWAY: environment.BESTWAY_SCRAPER_DIR || path.join(workspace, 'scraped_data/bestway'),
  COSTCUTTER: environment.COSTCUTTER_SCRAPER_DIR || path.join(workspace, 'scraped_data/Activehub'),
  DHAMECHA: environment.DHAMECHA_SCRAPER_DIR || path.join(workspace, 'scraped_data/Dhamecha/Golem'),
})[key];
const fields = {
  BESTWAY: { login: 'BESTWAY_EMAIL', password: 'BESTWAY_PASSWORD', scope: 'BESTWAY_ACCOUNT_SCOPE', session: '.bestway_private/session.json' },
  COSTCUTTER: { login: 'COSTCUTTER_USERNAME', password: 'COSTCUTTER_PASSWORD', scope: 'COSTCUTTER_ACCOUNT_SCOPE', session: '.private/costcutter-session.json' },
};

export function createSupplierAccountStore({ environment = process.env, files = fs, root } = {}) {
  const dataRoot = () => path.resolve(root || environment.SUPPLIER_SCRAPE_DATA_DIR || path.join(workspace, 'product-A-backend/.private-supplier-scrapes'));
  const definition = key => { if (!Object.hasOwn(fields, key)) throw failure('This supplier uses sign-in on its Android device, not a website password form.', 400); return fields[key]; };
  const readJson = async file => {
    try { return JSON.parse(await files.readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw failure('The saved supplier account configuration cannot be read. Ask the server administrator to check its private storage.', 503); }
  };
  const load = async (key, { environment: env = environment, directory = supplierDirectory(key, env), files: legacyFiles = files } = {}) => {
    const f = definition(key);
    let legacy = {};
    try { legacy = parseEnv(await legacyFiles.readFile(path.join(directory, '.env'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw failure('The supplier configuration file cannot be read. Ask the server administrator to check file permissions.', 503); }
    // Saved dashboard changes take precedence over the original deployment env,
    // and are reread by both API and worker without requiring a process restart.
    const saved = await readJson(path.join(dataRoot(), 'accounts', `${key}.json`));
    if (saved && (saved.version !== 1 || typeof saved.login !== 'string' || typeof saved.password !== 'string' || typeof saved.accountScope !== 'string')) {
      throw failure('The saved supplier account configuration is invalid. Ask the server administrator to repair its private storage.', 503);
    }
    const deployed = { ...env };
    // An unset/empty deployment variable must not hide a populated scraper .env.
    for (const field of [f.login, f.password, f.scope]) if (!deployed[field]?.trim()) delete deployed[field];
    return { ...legacy, ...deployed, ...(saved ? { [f.login]: saved.login, [f.password]: saved.password, [f.scope]: saved.accountScope } : {}) };
  };
  const account = async (key, job) => {
    const f = definition(key), config = await load(key);
    let scope = config[f.scope] || '';
    if (!scope && job) scope = await checkpointScope(key, job.id) || '';
    return { login: config[f.login] || '', accountScope: scope, passwordConfigured: !!config[f.password], loginLabel: key === 'BESTWAY' ? 'Bestway email address' : 'ActiveHub username' };
  };
  const checkpointScope = async (key, jobId) => {
    if (!jobId || !/^[A-Za-z0-9_-]+$/.test(jobId)) return null;
    const record = await readJson(path.join(dataRoot(), jobId, key === 'BESTWAY' ? 'account-context.json' : 'catalogue.checkpoint.json'));
    return key === 'BESTWAY' ? record?.accountScope : record?.pricing_context?.accountScope;
  };
  const save = async (key, input, job) => {
    const f = definition(key), current = await load(key);
    if (!input || Object.keys(input).some(k => !['login', 'password', 'accountScope'].includes(k))) throw failure('Only the supplier login, password and account label can be changed here.', 400);
    const login = typeof input.login === 'string' ? input.login.trim() : '';
    const scope = typeof input.accountScope === 'string' ? input.accountScope.trim() : '';
    const password = input.password === '' || input.password == null ? current[f.password] : input.password;
    if (!login || login.length > 254 || /[\r\n\0]/.test(login) || (key === 'BESTWAY' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(login))) throw failure(key === 'BESTWAY' ? 'Enter the email address used to sign in to Bestway.' : 'Enter the username used to sign in to ActiveHub.', 400);
    if (typeof password !== 'string' || !password || password.length > 4096 || password.includes('\0')) throw failure('Enter the supplier account password.', 400);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(scope)) throw failure('Enter an account label using letters, numbers, dots, underscores or hyphens (up to 80 characters).', 400);
    const changedLogin = !!current[f.login] && current[f.login].toLowerCase() !== login.toLowerCase();
    const savedScope = job ? await checkpointScope(key, job.id) : null;
    if (job && (changedLogin || [current[f.scope], savedScope].some(previous => previous && previous !== scope))) throw failure('This saved job belongs to a different supplier account. Stop it before changing the login or account label; its collected results will be retained for review.');
    if (changedLogin && scope === current[f.scope]) throw failure('Use a new account label when switching to a different supplier login. This keeps account prices separate.', 400);
    if (changedLogin && !input.password) throw failure('Enter the password for the new supplier login.', 400);
    const directory = path.join(dataRoot(), 'accounts');
    const target = path.join(directory, `${key}.json`), temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await files.mkdir(directory, { recursive: true, mode: 0o700 });
      await files.chmod(directory, 0o700);
      await files.writeFile(temporary, JSON.stringify({ version: 1, login, password, accountScope: scope }), { flag: 'wx', mode: 0o600 });
      await files.rename(temporary, target);
      // Updating credentials must verify the submitted account, not an old cookie.
      if (input.password || changedLogin) await files.rm(path.join(supplierDirectory(key, environment), f.session), { force: true });
    } catch { throw failure('Account settings could not be fully applied. Ask the server administrator to check private storage and saved-session permissions, then save again.', 503); }
    finally { await files.rm(temporary, { force: true }).catch(() => {}); }
    return { login, accountScope: scope, passwordConfigured: true, loginLabel: key === 'BESTWAY' ? 'Bestway email address' : 'ActiveHub username' };
  };
  return { load, account, save };
}
export const supplierAccounts = createSupplierAccountStore();
