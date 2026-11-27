import dotenv from 'dotenv';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import pg from 'pg';
import { createShopControlClient } from './lib/shopControlClient.js';
import { createPriceSyncStore } from './lib/priceSyncStore.js';
import { parseSyncArgs, runPriceSync } from './lib/priceSyncRunner.js';

dotenv.config({ path: new URL('../.env', import.meta.url) });
setDefaultAutoSelectFamilyAttemptTimeout(3000);
// Prisma timestamps without a timezone represent UTC, independently of the CLI host.
pg.types.setTypeParser(1114, value => new Date(`${value.replace(' ', 'T')}Z`));

const help = `Synchronize supplier purchase prices from ShopControl.

  npm run sync:prices -- --all
  npm run sync:prices -- --all --supplier=united
  npm run sync:prices -- --barcode=9322214007806
  npm run sync:prices -- --all --dry-run
  npm run sync:prices -- --all --resume
  npm run sync:prices -- --supplier=dhamecha --branch=2

No --barcode means all unique valid Product.barcode values from the database.
--dry-run makes no database writes; its checkpoint is separate from an apply run.
--resume skips completed pairs and retries failed pairs from the matching run.
--batch-size=100 and --concurrency=3 control workload; concurrency is capped at 20.
Credentials: configure SHOPCONTROL_USERNAME + SHOPCONTROL_PASSWORD, or an
existing SHOPCONTROL_COOKIE / SHOPCONTROL_AUTHORIZATION in .env.
See docs/price-synchronization.md for setup, reporting, and packaging rules.`;

let pool;
const controller = new AbortController();
const stop = () => {
  if (!controller.signal.aborted) console.log('Stopping after in-flight database work; progress is saved for --resume.');
  controller.abort();
};
try {
  const options = parseSyncArgs(process.argv.slice(2));
  if (options.help) console.log(help);
  else {
    if (!process.env.DATABASE_URL) throw Object.assign(new Error('Set DATABASE_URL in the backend .env.'), { code: 'CONFIG_REQUIRED' });
    if (!process.env.SHOPCONTROL_COOKIE?.trim() && !process.env.SHOPCONTROL_AUTHORIZATION?.trim()
      && !(process.env.SHOPCONTROL_USERNAME?.trim() && process.env.SHOPCONTROL_PASSWORD)) {
      throw Object.assign(new Error('Configure SHOPCONTROL_USERNAME + SHOPCONTROL_PASSWORD, or an existing SHOPCONTROL_COOKIE / SHOPCONTROL_AUTHORIZATION in the backend .env. No API requests or database writes were made.'), { code: 'CONFIG_REQUIRED' });
    }
    const client = createShopControlClient({ env: process.env });
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: options.concurrency + 2,
      connectionTimeoutMillis: 30000, idleTimeoutMillis: 30000,
      // Transaction-local settings in the store also work through the existing pooler.
      application_name: 'paymi-shopcontrol-price-sync' });
    pool.on('error', () => {});
    const store = createPriceSyncStore({ pool });
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const report = await runPriceSync({ options, store, client, signal: controller.signal });
    process.exitCode = report.status === 'interrupted' ? 130 : report.status.startsWith('paused_') ? 3 : report.status === 'completed_with_failures' ? 2 : 0;
  }
} catch (error) {
  const code = /^[A-Z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'SYNC_FAILED';
  const safeCodes = new Set(['CONFIG_REQUIRED', 'INVALID_ARGUMENT', 'INVALID_BARCODE', 'NO_CHECKPOINT',
    'CHECKPOINT_MISMATCH', 'INVALID_CHECKPOINT', 'RUN_LOCKED', 'INTERRUPTED', 'SCHEMA_REQUIRED', 'SUPPLIER_NOT_FOUND',
    'PRICE_SYNC_SCHEMA_REQUIRED', 'SUPPLIER_SHOP_CONFLICT', 'PRICE_SYNC_ALREADY_RUNNING', 'PRICE_SYNC_COMMIT_UNKNOWN', 'INVALID_CONFIG']);
  console.error(`${code}: ${safeCodes.has(code) ? error.message : 'Synchronization could not complete. Check database/API configuration and the saved report, then use --resume.'}`);
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  await pool?.end();
}
