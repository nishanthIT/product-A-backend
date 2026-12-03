import { failure } from './core.js';

// Serialize credential changes and explicit session preparation across API
// processes. Do not hold an open transaction during a supplier network login.
export async function withSupplierSession(db, key, action) {
  const client = await db.connect();
  const name = `supplier-session:${key}`;
  let locked = false;
  let connectionError, unlockError;
  const onError = error => { connectionError ||= error; };
  client.on?.('error', onError);
  try {
    locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) locked', [name])).rows[0].locked;
    if (!locked) throw failure('Another account check or update is in progress for this supplier. Wait for it to finish, then retry.');
    const result = await action();
    if (connectionError) throw connectionError;
    return result;
  } finally {
    try { if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [name]); }
    catch (error) { unlockError=error; throw error; }
    finally { client.removeListener?.('error', onError); client.release(connectionError || unlockError); }
  }
}
