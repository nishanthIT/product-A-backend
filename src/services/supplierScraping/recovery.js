/** Only structured, public diagnostics. Never forward process stderr or credentials. */
export function supplierRecovery(key, ready) {
  const code = String(ready.code || (ready.available ? 'RUNTIME_READY' : 'SESSION_CHECK_FAILED')).toUpperCase();
  const accountEditable = key === 'BESTWAY' || key === 'COSTCUTTER';
  const login = ['ACCOUNT_SCOPE_REQUIRED', 'LOGIN_CONFIGURATION_REQUIRED', 'LOGIN_REQUIRED', 'AUTH_REQUIRED'].includes(code);
  const environment = /MISSING|DEPENDENCIES|INVALID_DEVICE|START_FAILED|CONFIGURATION_UNREADABLE/.test(code);
  return { code, category: ready.available ? 'ready' : login ? 'account' : environment ? 'worker' : 'supplier', accountEditable,
    action: ready.available ? 'Ready to retry.' : login && accountEditable ? 'Open Account details, enter the supplier login and account label, then save and retry. If verification or consent is requested, complete sign-in in the supplier browser on the worker.'
      : login ? 'Sign in to the Dhamecha Android app on the worker, complete any verification, and select Croydon (depot 4). Then retry here.'
      : environment ? 'The server administrator must repair the scraper installation on this worker. Re-entering an account password will not repair missing tools.'
      : 'Resolve the supplier or device issue described above, then retry. Your saved results are retained.' };
}
