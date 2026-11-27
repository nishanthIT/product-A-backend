import 'dotenv/config';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import pg from 'pg';

export const migrations = ['20261113100000_product_barcode_lookup_index', '20261122120000_local_first_catalog', '20261122120000_local_list_sync'];
/** Only these three additive migrations; one transaction, never an implicit db push/reset. */
export async function migrateLocalFirst(db, { apply = false } = {}) {
  const files = await Promise.all(migrations.map(async name => {
    const sql = await fs.readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));
  let committing = false;
  await db.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    await db.query('SET LOCAL search_path TO public, pg_catalog');
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL statement_timeout='120s'");
    if (apply) await db.query("SELECT pg_advisory_xact_lock(hashtextextended('paymi-local-first-deploy',0))");
    const ledger = (await db.query('SELECT migration_name,checksum,finished_at FROM _prisma_migrations WHERE migration_name=ANY($1::text[]) AND rolled_back_at IS NULL', [migrations])).rows;
    const results = [];
    for (const file of files) {
      const entries = ledger.filter(row => row.migration_name === file.name);
      if (entries.length > 1 || entries.some(row => !row.finished_at || row.checksum !== file.checksum)) {
        throw Object.assign(new Error('Migration ledger/checksum needs review'), { code: 'MIGRATION_REVIEW_REQUIRED' });
      }
      const applied = entries.length === 1;
      if (apply && !applied) {
        await db.query(file.sql);
        await db.query('INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,finished_at,applied_steps_count) VALUES($1,$2,$3,now(),now(),1)', [randomUUID(), file.checksum, file.name]);
      }
      results.push({ migration: file.name, checksum: file.checksum, alreadyApplied: applied, appliedNow: apply && !applied });
    }
    committing = apply;
    await db.query('COMMIT');
    return { mode: apply ? 'apply' : 'read-only', committed: apply, migrations: results };
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    error.commitStatus = committing ? 'unknown; inspect migration ledger before retrying' : 'not committed';
    throw error;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  setDefaultAutoSelectFamilyAttemptTimeout(3000);
  let db;
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || args[0] && !['--dry-run', '--apply'].includes(args[0])) throw Object.assign(new Error(), { code: 'USE_DRY_RUN_OR_APPLY' });
    if (!process.env.DATABASE_URL) throw Object.assign(new Error(), { code: 'DATABASE_URL_REQUIRED' });
    db = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 15000, application_name: 'paymi-local-first-migration' });
    db.on('error', () => {});
    await db.connect(); console.log(JSON.stringify(await migrateLocalFirst(db, { apply: args[0] === '--apply' }), null, 2));
  } catch (error) { console.error(JSON.stringify({ code: error.code || 'MIGRATION_FAILED', commitStatus: error.commitStatus || 'not started' })); process.exitCode = 1; }
  finally { await db?.end().catch(() => {}); }
}
