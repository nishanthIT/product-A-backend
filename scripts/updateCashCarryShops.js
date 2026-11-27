import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config({ path: new URL('../.env', import.meta.url) });
setDefaultAutoSelectFamilyAttemptTimeout(3000);

const apply = process.argv.includes('--apply');
if (process.argv.slice(2).some(arg => !['--apply', '--dry-run'].includes(arg))
  || (apply && process.argv.includes('--dry-run'))) {
  throw new Error('Usage: node scripts/updateCashCarryShops.js [--dry-run | --apply]');
}

const targets = [
  { name: 'Dhamecha', aliases: ['DAM&CHA CASH & CARRY', 'Dhamecha'], required: true },
  { name: 'Booker', aliases: ['Book&er cash and carry', 'Booker'], required: true },
  { name: 'Parfetts', aliases: ['Parfetts'] },
  { name: 'United', aliases: ['United'] },
];
const normalize = name => name.trim().toLowerCase();
const db = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 30000,
  application_name: 'paymi-update-cash-carry-shops',
});
db.on('error', () => {});
let commitSent = false;
try {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  await db.connect();
  await db.query(apply ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await db.query('SET LOCAL search_path TO public, pg_catalog');
  await db.query("SET LOCAL lock_timeout = '5s'");
  await db.query("SET LOCAL statement_timeout = '30s'");
  // Shop names are not unique. Serialize this small update against other shop writes.
  if (apply) await db.query('LOCK TABLE "Shop" IN SHARE ROW EXCLUSIVE MODE');
  const before = (await db.query('SELECT * FROM "Shop" ORDER BY id')).rows;
  const plan = targets.map(target => {
    const matches = before.filter(shop => shop.shopType === 'WHOLESALE'
      && target.aliases.map(normalize).includes(normalize(shop.name)));
    if (matches.length > 1 || (target.required && !matches.length)) {
      throw Object.assign(new Error(`Expected one wholesale shop for ${target.name}; found ${matches.length}.`), { code: 'SHOP_MATCH_CONFLICT' });
    }
    const existing = matches[0];
    return {
      id: existing?.id ?? null,
      previousName: existing?.name ?? null,
      name: target.name,
      action: !existing ? 'create' : existing.name === target.name ? 'unchanged' : 'rename',
    };
  });
  const existingIds = plan.filter(item => item.id).map(item => item.id);
  const productsBefore = (await db.query('SELECT "shopId", count(*)::int AS count FROM "ProductAtShop" WHERE "shopId" = ANY($1::text[]) GROUP BY "shopId" ORDER BY "shopId"', [existingIds])).rows;
  if (apply) {
    for (const item of plan) {
      if (item.action === 'rename') {
        const result = await db.query('UPDATE "Shop" SET name = $1, "updatedAt" = now() WHERE id = $2 AND name = $3', [item.name, item.id, item.previousName]);
        assert.equal(result.rowCount, 1);
      } else if (item.action === 'create') {
        item.id = randomUUID();
        // Contact details were not supplied; leave them blank rather than invent them.
        await db.query('INSERT INTO "Shop" (id, name, address, mobile, "shopType", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, now(), now())', [item.id, item.name, '', '', 'WHOLESALE']);
      }
    }
    const after = (await db.query('SELECT * FROM "Shop" ORDER BY id')).rows;
    assert.equal(after.length, before.length + plan.filter(item => item.action === 'create').length);
    for (const original of before) {
      const current = after.find(shop => shop.id === original.id);
      const change = plan.find(item => item.id === original.id && item.action === 'rename');
      assert.deepEqual(current, change ? { ...original, name: change.name, updatedAt: current.updatedAt } : original);
    }
    for (const item of plan) {
      const matches = after.filter(shop => shop.shopType === 'WHOLESALE' && normalize(shop.name) === normalize(item.name));
      assert.equal(matches.length, 1);
      assert.equal(matches[0].id, item.id);
      assert.equal(matches[0].name, item.name);
    }
    const productsAfter = (await db.query('SELECT "shopId", count(*)::int AS count FROM "ProductAtShop" WHERE "shopId" = ANY($1::text[]) GROUP BY "shopId" ORDER BY "shopId"', [existingIds])).rows;
    assert.deepEqual(productsAfter, productsBefore);
  }
  commitSent = apply;
  await db.query('COMMIT');
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', committed: apply, shops: plan, existingProductCounts: productsBefore }, null, 2));
} catch (error) {
  await db.query('ROLLBACK').catch(() => {});
  console.error(JSON.stringify({
    code: error.code || 'SHOP_UPDATE_FAILED',
    committed: commitSent ? null : false,
    message: error.code === 'SHOP_MATCH_CONFLICT' ? error.message
      : commitSent ? 'Commit status unknown. Run --dry-run to inspect before retrying.'
        : 'Shop update did not commit. Check the database connection and rerun --dry-run.',
  }));
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
