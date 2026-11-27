import 'dotenv/config';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { Prisma } from '@prisma/client';

export const migrationName = '20261115120000_contextual_security_center';
const tables = ['SecurityIncident', 'SecurityAccountState', 'SecurityCandidate'];
const transientConnection = error => ['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN'].includes(error.code)
  || error.message === 'timeout expired' || error.message === 'Connection terminated due to connection timeout';

// Retry only before a client connects: no transaction or COMMIT is replayed.
export async function connectMigrationDatabase({ connectionString, attempts = 3, createClient = config => new pg.Client(config), pause = delay, report = () => {} } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const db = createClient({ connectionString, connectionTimeoutMillis: 30000, application_name: 'paymi-contextual-security-migration' });
    // A disconnected idle socket must report through the query/transaction path,
    // rather than become an unhandled EventEmitter error containing driver data.
    db.on('error', () => {});
    try { await db.connect(); return db; }
    catch (error) {
      await db.end().catch(() => {});
      error.migrationStage = 'connect'; error.connectionAttempts = attempt;
      error.migrationCommitStatus = 'not-committed';
      if (attempt === attempts || !transientConnection(error)) throw error;
      report({ stage: 'connect', code: error.code || 'CONNECTION_TIMEOUT', attempt, retrying: true });
      await pause(1000);
    }
  }
}

export function contextualMigrationFailure(error) {
  const unknown = error.migrationCommitStatus === 'unknown';
  const stage = error.migrationStage || 'connect';
  return {
    migration: migrationName, stage, code: error.code || 'MIGRATION_FAILED',
    connectionAttempts: error.connectionAttempts,
    committed: unknown ? null : false, recheckRequired: unknown,
    action: unknown ? 'COMMIT acknowledgement was lost. Run npm run security:migrate to inspect the ledger before retrying --apply.'
      : stage === 'connect' ? 'No migration SQL ran. Check database network reachability and retry. Prisma generate does not create tables.'
        : error.code === 'SECURITY_MIGRATION_REVIEW_REQUIRED' ? error.message
          : 'The migration did not commit. Run npm run security:migrate to inspect the schema before retrying.',
  };
}

export async function migrateContextualSecurity(db, { apply = false } = {}) {
  const sql = await fs.readFile(new URL(`../prisma/migrations/${migrationName}/migration.sql`, import.meta.url), 'utf8');
  const checksum = createHash('sha256').update(sql).digest('hex');
  let stage = 'begin', commitSent = false;
  try {
    await db.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    stage = 'inspect';
    await db.query('SET LOCAL search_path TO public, pg_catalog');
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL statement_timeout='60s'");
    if (apply) { stage = 'lock'; await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [migrationName]); stage = 'inspect'; }
    const ledger = (await db.query('SELECT checksum,finished_at FROM _prisma_migrations WHERE migration_name=$1 AND rolled_back_at IS NULL', [migrationName])).rows;
    if (ledger.length > 1 || (ledger.length && (!ledger[0].finished_at || ledger[0].checksum !== checksum))) throw Object.assign(new Error('Migration ledger/checksum mismatch; review required'), { code: 'SECURITY_MIGRATION_REVIEW_REQUIRED' });
    const present = (await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name=ANY($1::text[])`, [tables])).rows;
    if (present.length !== (ledger.length ? tables.length : 0)) throw Object.assign(new Error('Partial or unrecorded schema; review required before migration'), { code: 'SECURITY_MIGRATION_REVIEW_REQUIRED' });
    if (ledger.length) {
      for (const table of tables) {
        const model = Prisma.dmmf.datamodel.models.find(item => item.name === table);
        if (!model) throw new Error('Regenerate the Prisma client before migration');
        const columns = model.fields.filter(field => field.kind !== 'object').map(field => `"${field.name}"`).join(',');
        await db.query(`SELECT ${columns} FROM "${table}" LIMIT 0`);
      }
    }
    const automatic = (await db.query(`SELECT count(*)::int count FROM "SecurityRestriction" WHERE source='automatic' AND scope='catalogue' AND "liftedAt" IS NULL`)).rows[0].count;
    if (apply && !ledger.length) {
      stage = 'apply';
      await db.query(sql);
      stage = 'record';
      await db.query('INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,finished_at,applied_steps_count) VALUES($1,$2,$3,now(),now(),1)', [randomUUID(), checksum, migrationName]);
    }
    // A repeat run must describe the effective saved mode, not claim monitor
    // mode after an administrator has deliberately enabled enforcement.
    const savedMode = ledger.length
      ? (await db.query('SELECT "values" FROM "SecurityPolicy" WHERE id=$1', ['default'])).rows[0]?.values?.enforcementMode
      : 0;
    const enforcementMode = ({ 0: 'monitor', 1: 'warnings', 2: 'progressive' })[savedMode] || 'monitor';
    stage = 'commit'; commitSent = apply && !ledger.length;
    await db.query('COMMIT');
    return { migration: migrationName, checksum, mode: apply ? 'apply' : 'dry-run', alreadyApplied: !!ledger.length, appliedNow: apply && !ledger.length, tablesCreated: ledger.length ? [] : tables, oldAutomaticCatalogueRestrictionsToLift: ledger.length ? 0 : automatic, enforcementMode, telemetryRetentionDays: 10 };
  } catch (error) {
    error.migrationStage = stage;
    error.migrationCommitStatus = commitSent ? 'unknown' : 'not-committed';
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Node's default 250ms per-address attempt can abandon a working remote
  // IPv4 route before it connects when the provider also advertises IPv6.
  // Preserve TLS/hostname validation; never replace the configured hostname.
  setDefaultAutoSelectFamilyAttemptTimeout(3000);
  let db;
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args[0] && !['--dry-run', '--apply'].includes(args[0]))) throw Object.assign(new Error('Usage: npm run security:migrate -- [--dry-run|--apply]'), { code: 'SECURITY_MIGRATION_REVIEW_REQUIRED', migrationStage: 'arguments' });
    if (!process.env.DATABASE_URL) throw Object.assign(new Error('DATABASE_URL is required'), { code: 'DATABASE_URL_REQUIRED' });
    db = await connectMigrationDatabase({ connectionString: process.env.DATABASE_URL, report: progress => console.error(JSON.stringify(progress)) });
    console.log(JSON.stringify(await migrateContextualSecurity(db, { apply: args[0] === '--apply' }), null, 2));
  } catch (error) { console.error(JSON.stringify(contextualMigrationFailure(error), null, 2)); process.exitCode = 1; }
  finally { await db?.end().catch(() => {}); }
}
