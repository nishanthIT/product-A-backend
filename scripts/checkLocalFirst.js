import 'dotenv/config';
import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

const catalogTables = ['CatalogRevision', 'CatalogProductVersion', 'ProductUsage', 'CatalogProductDeletion'];
const children = ['ProductAtShop', 'ProductPackaging', 'PriceTier', 'SupplierCurrentPrice', 'BundlePromotionBuyItem', 'BundlePromotionGetItem'];
const gates = ['Product', ...children, 'Shop', 'BundlePromotion'];
const expectedTriggers = [
  ...gates.map(table => `${table}.paymi_catalog_write_gate`),
  ...children.map(table => `${table}.paymi_catalog_child`),
  'Product.paymi_catalog_product', 'Product.paymi_catalog_delete_protection',
  'Shop.paymi_catalog_shop', 'BundlePromotion.paymi_catalog_bundle', 'ListProduct.paymi_catalog_list_usage',
];
const functions = ['paymi_catalog_write_gate', 'paymi_catalog_touch', 'paymi_catalog_product_changed', 'paymi_catalog_child_changed',
  'paymi_catalog_shop_changed', 'paymi_catalog_bundle_changed', 'paymi_catalog_usage', 'paymi_catalog_protection', 'paymi_catalog_before_delete'];
const indexes = ['Product_caseBarcode_idx', 'ProductPackaging_caseBarcode_idx', 'ListProduct_listId_idx',
  'ListProduct_productAtShopId_idx', 'ProductAtShop_productId_idx', 'ProductUsage_lastUsedAt_idx', 'ProductUsage_effective_use_idx'];

/** Accepts a pg client; never applies migrations or reads personal/account data. */
export async function checkLocalFirst(db) {
  await db.query('BEGIN READ ONLY');
  try {
    await db.query("SET LOCAL statement_timeout='15s'");
    const { rows: [schema] } = await db.query(`SELECT
      ARRAY(SELECT tablename FROM pg_tables WHERE schemaname='public') AS tables,
      ARRAY(SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND i.indisvalid) AS indexes,
      ARRAY(SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') AS functions,
      ARRAY(SELECT c.relname || '.' || t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')) AS triggers`);
    const missing = {
      tables: [...catalogTables, 'ListSyncReceipt'].filter(name => !schema.tables.includes(name)),
      indexes: indexes.filter(name => !schema.indexes.includes(name)),
      functions: functions.filter(name => !schema.functions.includes(name)),
      triggers: expectedTriggers.filter(name => !schema.triggers.includes(name)),
    };
    let seed = null;
    if (catalogTables.every(name => schema.tables.includes(name))) {
      seed = (await db.query(`SELECT
        EXISTS(SELECT 1 FROM "CatalogRevision" WHERE id=1) AS initialized,
        (SELECT count(*)::int FROM "Product" p LEFT JOIN "CatalogProductVersion" v ON v."productId"=p.id WHERE v."productId" IS NULL OR v.deleted) AS "unversionedProducts",
        (SELECT count(*)::int FROM "Product" p LEFT JOIN "ProductUsage" u ON u."productId"=p.id WHERE u."productId" IS NULL) AS "untrackedProducts"`)).rows[0];
    }
    const ready = Object.values(missing).every(items => items.length === 0) && !!seed?.initialized && seed.unversionedProducts === 0 && seed.untrackedProducts === 0;
    await db.query('COMMIT');
    return { ready, mode: 'read-only', missing, seed, requiredMigrations: [
      '20261113100000_product_barcode_lookup_index', '20261122120000_local_first_catalog', '20261122120000_local_list_sync',
    ], nextStep: ready ? 'Verify authenticated product lookup and identity sync on the deployed backend.' : 'Apply the listed additive migrations through the database release process, then rerun this check. Prisma generate/db push alone is insufficient.' };
  } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  setDefaultAutoSelectFamilyAttemptTimeout(3000);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 15000,
    options: '-c default_transaction_read_only=on', application_name: 'paymi-local-first-preflight' });
  db.on('error', () => {});
  try {
    if (!process.env.DATABASE_URL) throw Object.assign(new Error(), { code: 'DATABASE_URL_REQUIRED' });
    await db.connect(); const result = await checkLocalFirst(db); console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  } catch (error) { console.error(JSON.stringify({ ready: false, code: error.code || 'PREFLIGHT_FAILED' })); process.exitCode = 1; }
  finally { await db.end().catch(() => {}); }
}
