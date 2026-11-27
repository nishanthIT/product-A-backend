import { createHash, randomUUID } from 'node:crypto';
import { gtin, barcodeAliases } from '../../src/services/productBarcodes.js';
import { getEffectivePrice } from '../../src/services/supplierPricing.js';

const names = { dhamecha: 'Dhamecha', united: 'United', bestway: 'Bestway', booker: 'Booker', parfetts: 'Parfetts' };
const stable = value => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
// PostgreSQL jsonb sorts object keys. Context identity must survive that reorder.
const hash = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const counts = () => Object.fromEntries(['associationsCreated','associationsUpdated','unitPricesCreated','unitPricesUpdated','unitPricesUnchanged','quantityPricesUpdated','quantityPricesCreated','quantityPricesUnchanged','priceChanges','historyEntries'].map(key => [key, 0]));
const money = value => {
  const text = String(value ?? '');
  if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(text) || Number(text) <= 0) throw fail('INVALID_PRICE', 'Supplier purchase prices must be positive GBP amounts with at most two decimal places.');
  return Number(text).toFixed(2);
};
const equalMoney = (left, right) => left != null && right != null && Number(left) === Number(right);
const json = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const skipped = reason => ({ status: 'skipped', reason, counts: counts() });

/** Existing pack-priced associations keep their unit basis so saved list totals stay valid. */
export function buildQuantityPrices(product) {
  const prices = new Map([[1, money(product.unitPrice)]]);
  for (const tier of product.quantityPrices || []) {
    if (!Number.isSafeInteger(tier.quantity) || tier.quantity < 1 || tier.quantity > 100000) throw fail('INVALID_QUANTITY', 'Supplier quantity must be an integer from 1 to 100000.');
    const price = money(tier.price);
    if (prices.has(tier.quantity) && prices.get(tier.quantity) !== price) throw fail('CONFLICTING_QUANTITY_PRICE', 'Supplier returned different prices for the same quantity.');
    prices.set(tier.quantity, price);
  }
  return [...prices].sort(([a], [b]) => a - b).map(([quantity, price]) => ({ quantity, price }));
}

export function createPriceSyncStore({ pool }) {
  if (!pool?.query || !pool?.connect) throw new Error('A PostgreSQL connection pool is required.');
  let shops;
  return {
    async initialize({ suppliers = Object.keys(names) } = {}) {
      const required = ['Product','Shop','ProductAtShop','PriceTier','ProductPackaging','SupplierCurrentPrice','SupplierPriceHistory'];
      const present = (await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=ANY($1::text[])`, [required])).rows.map(row => row.table_name);
      const missing = required.filter(table => !present.includes(table));
      if (missing.length) throw fail('PRICE_SYNC_SCHEMA_REQUIRED', `Missing existing pricing tables: ${missing.join(', ')}. Apply the reviewed supplier-scraping migration before price synchronization.`);
      const candidates = (await pool.query('SELECT id,name,"shopType" FROM "Shop" WHERE "shopType"=\'WHOLESALE\'')).rows;
      shops = {};
      for (const supplier of suppliers) {
        if (!names[supplier]) throw fail('UNKNOWN_SUPPLIER', 'Unsupported supplier.');
        const matches = candidates.filter(row => row.name.trim().toLowerCase() === names[supplier].toLowerCase());
        if (matches.length !== 1) throw fail('SUPPLIER_SHOP_CONFLICT', `Expected one wholesale shop named ${names[supplier]}; found ${matches.length}.`);
        shops[supplier] = { id: matches[0].id, name: matches[0].name };
      }
      const database = (await pool.query('SELECT current_database() AS name, current_schema() AS schema')).rows[0];
      const configuredUrl = pool.options?.connectionString ? new URL(pool.options.connectionString) : null;
      if (configuredUrl) database.host = configuredUrl.host;
      // Hash target identity; connection credentials never enter state files.
      return { shops, identity: hash({ database, shops }) };
    },

    async *iterateBarcodes({ batchSize = 100, barcode } = {}) {
      if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10000) throw fail('INVALID_BATCH_SIZE', 'Invalid database batch size.');
      if (barcode) {
        const canonical = gtin(barcode);
        if (!canonical) { yield { productId: null, barcode, status: 'invalid' }; return; }
        const rows = (await pool.query('SELECT id,barcode FROM "Product" WHERE btrim(barcode)=ANY($1::text[]) ORDER BY id', [barcodeAliases(canonical)])).rows;
        if (!rows.length) { yield { productId: null, barcode: canonical, status: 'invalid', reason: 'barcode_not_in_database' }; return; }
        yield { productId: rows.length === 1 ? rows[0].id : null, barcode: rows.length === 1 ? rows[0].barcode.trim() : barcode, status: rows.length === 1 ? 'valid' : 'ambiguous', duplicateCount: Math.max(0, rows.length - 1), rowCount: rows.length };
        return;
      }
      const db = await pool.connect();
      try {
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        // Group padded GTIN aliases before paging. A shared barcode across two
        // masters is quarantined, never assigned to the first matching product.
        await db.query(`DECLARE price_sync_barcodes NO SCROLL CURSOR FOR WITH grouped AS (
          SELECT CASE WHEN btrim(barcode) ~ '^(\\d{8}|\\d{12}|\\d{13}|\\d{14})$' THEN lpad(btrim(barcode),14,'0')
            ELSE 'invalid:' || COALESCE(barcode,'') || ':' || id END AS key,
            min(id) AS "productId", min(btrim(barcode)) AS barcode, count(*)::int AS matches
          FROM "Product" GROUP BY 1
        ) SELECT * FROM grouped ORDER BY key`);
      while (true) {
        const rows = (await db.query(`FETCH FORWARD ${batchSize} FROM price_sync_barcodes`)).rows;
        if (!rows.length) return;
        for (const row of rows) {
          const canonical = gtin(row.barcode);
          yield { productId: row.matches === 1 ? row.productId : null, barcode: row.barcode || '', status: !canonical ? 'invalid' : row.matches > 1 ? 'ambiguous' : 'valid', duplicateCount: Math.max(0, row.matches - 1), rowCount: row.matches };
        }
      }
      } finally { try { await db.query('ROLLBACK'); } finally { db.release(); } }
    },

    async syncProduct({ productId, barcode, supplier, branch = null, product, dryRun = false, runId }) {
      if (!shops?.[supplier]) throw fail('STORE_NOT_INITIALIZED', 'Initialize the selected supplier shops first.');
      if (!runId || typeof runId !== 'string') throw fail('RUN_ID_REQUIRED', 'A synchronization run ID is required.');
      const canonical = gtin(barcode);
      if (!canonical || canonical !== gtin(product?.barcode) || (product.supplier && product.supplier !== supplier)) return skipped('supplier_product_identity_mismatch');
      if (product.branch != null && String(product.branch) !== String(branch)) return skipped('supplier_branch_mismatch');
      const quantities = buildQuantityPrices(product);
      const observedAt = new Date(product.observedAt);
      if (!Number.isFinite(observedAt.getTime())) throw fail('INVALID_OBSERVATION_TIME', 'Supplier observation time is required.');
      // pg serializes Date objects in the host timezone; Prisma timestamp columns
      // omit timezone, so bind a UTC ISO string instead of a Date object.
      const observedAtSql = observedAt.toISOString();
      const shopId = shops[supplier].id;
      const context = { source: 'SHOPCONTROL', supplier, branch: branch == null ? null : String(branch) };
      const contextKey = hash(context), receiptKey = hash([runId, contextKey]);
      const db = await pool.connect();
      let commitSent = false;
      try {
        await db.query(dryRun ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
        await db.query("SET LOCAL lock_timeout='5s'");
        await db.query("SET LOCAL statement_timeout='30s'");
        if (!dryRun) {
          await db.query("SET LOCAL paymi.supplier_sync='on'");
          await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`price-sync:${shopId}:${productId}`]);
        }
        // Both branches use existing indexes. The catalogue snapshot already
        // grouped whitespace/padded aliases; recheck this master and indexed aliases
        // per write without rescanning the entire catalogue for every supplier.
        const masters = (await db.query(`SELECT id,barcode FROM "Product" WHERE barcode=ANY($1::text[]) OR id=$2${dryRun ? '' : ' FOR SHARE'}`, [barcodeAliases(canonical), productId])).rows;
        if (masters.length !== 1 || masters[0].id !== productId || gtin(masters[0].barcode) !== canonical) { await db.query('ROLLBACK'); return skipped('catalogue_identity_changed_or_ambiguous'); }
        const association = (await db.query(`SELECT * FROM "ProductAtShop" WHERE "shopId"=$1 AND "productId"=$2${dryRun ? '' : ' FOR UPDATE'}`, [shopId, productId])).rows[0];
        const receipt = association?.sourcePricing?.priceSyncReceipts?.[receiptKey];
        if (receipt) { await db.query('ROLLBACK'); return { ...receipt, replayed: true }; }
        const tiers = association ? (await db.query(`SELECT * FROM "PriceTier" WHERE "productAtShopId"=$1${dryRun ? '' : ' FOR UPDATE'}`, [association.id])).rows : [];
        const packaging = (await db.query('SELECT * FROM "ProductPackaging" WHERE "productId"=$1', [productId])).rows;
        const existingCurrent = association ? (await db.query(`SELECT * FROM "SupplierCurrentPrice" WHERE "productAtShopId"=$1${dryRun ? '' : ' FOR UPDATE'}`, [association.id])).rows : [];
        // Existing case bases retain their price basis; an unverified legacy base
        // receives an explicit quantity-one tier without guessing its pack size.
        const baseQuantity = association ? association.unitsPerPack ?? null : 1;
        const oldContext = association?.sourcePricing?.shopControl?.context;
        const project = !oldContext || hash(oldContext) === contextKey;
        const legacyDepots = association?.sourcePricing?.records?.map(row => row.depot).filter(value => value != null) || [];
        if (!oldContext && branch != null && legacyDepots.some(value => String(value) !== String(branch))) { await db.query('ROLLBACK'); return skipped('existing_supplier_depot_differs'); }
        if (project && association?.offerPrice != null && !['DHAMECHA_CURRENT','SUPPLIER_SYNC_CURRENT'].includes(association.offerPriceSource)
          && (!association.offerExpiryDate || new Date(association.offerExpiryDate) > observedAt)) { await db.query('ROLLBACK'); return skipped('manual_promotion_preserved'); }
        if (existingCurrent.some(row => row.manualOverride && (project || row.pricingContextKey === contextKey))) { await db.query('ROLLBACK'); return skipped('manual_price_override_preserved'); }
        const result = { status: association ? 'unchanged' : 'created', counts: counts(), compatibilityProjected: project };
        if (!project) result.reason = 'other_branch_projection_preserved';
        if (!association) result.counts.associationsCreated = 1;
        const parentId = association?.id || randomUUID();
        const operations = [];
        for (const { quantity, price } of quantities) {
          const isBase = quantity === baseQuantity;
          const existingTier = tiers.find(row => row.quantity === quantity);
          const target = isBase ? association : existingTier;
          if (project && !isBase && existingTier && !existingTier.packagingId && existingTier.sourcePricing?.quantityBasis !== 'RETAIL_UNITS' && (baseQuantity == null || baseQuantity > 1)) {
            await db.query('ROLLBACK'); return skipped('legacy_tier_quantity_basis_ambiguous');
          }
          if (target?.packagingId) {
            const pack = packaging.find(row => row.id === target.packagingId);
            if (!pack || pack.unitsPerCase !== quantity) { await db.query('ROLLBACK'); return skipped('existing_packaging_quantity_mismatch'); }
          }
          const sourceTime = target?.priceObservedAt || (isBase ? target?.updatedAt : null);
          const prior = existingCurrent.find(row => row.pricingContextKey === contextKey && (row.configurationKey === `quantity:${quantity}` || (isBase ? row.configurationKey === 'base' : existingTier && row.priceTierId === existingTier.id)));
          if ((prior?.observedAt && new Date(prior.observedAt) > observedAt) || (project && sourceTime && new Date(sourceTime) > observedAt)) { await db.query('ROLLBACK'); return skipped('newer_existing_price_preserved'); }
          const storedPrevious = prior?.effectivePrice ?? (project && target ? isBase ? getEffectivePrice(target, observedAt).price : target.price : null);
          const previous = Number(storedPrevious) > 0 ? storedPrevious : null;
          const changed = previous != null && !equalMoney(previous, price);
          const priceNew = previous == null;
          if (quantity === 1) result.counts[priceNew ? 'unitPricesCreated' : changed ? 'unitPricesUpdated' : 'unitPricesUnchanged']++;
          if (!isBase) result.counts[priceNew ? 'quantityPricesCreated' : changed ? 'quantityPricesUpdated' : 'quantityPricesUnchanged']++;
          else if (quantity > 1) result.counts[changed ? 'quantityPricesUpdated' : 'quantityPricesUnchanged']++;
          if (changed) { result.counts.priceChanges++; result.counts.historyEntries++; }
          const tierId = isBase ? null : existingTier?.id || (project ? randomUUID() : null);
          const packageMatches = packaging.filter(row => row.unitsPerCase === quantity);
          const packagingId = target?.packagingId || (quantity > 1 && packageMatches.length === 1 ? packageMatches[0].id : null);
          operations.push({ quantity, price, isBase, target, previous, changed, priceNew, tierId, packagingId, currentId: prior?.id || randomUUID(), configurationKey: prior?.configurationKey || `quantity:${quantity}`, prior });
        }
        if (association && operations.some(op => op.changed || op.priceNew)) { result.status = 'updated'; result.counts.associationsUpdated = 1; }
        if (dryRun) { await db.query('ROLLBACK'); return result; }
        if (!association) await db.query('INSERT INTO "ProductAtShop" (id,"shopId","productId",price,"unitsPerPack","sourcePricing","priceObservedAt","updatedAt") VALUES ($1,$2,$3,$4,1,$5,$6,now())', [parentId, shopId, productId, money(product.unitPrice), {}, observedAtSql]);
        const safeProduct = { ...product, observedAt: observedAt.toISOString() };
        let parentSource = { ...json(association?.sourcePricing) };
        for (const op of operations) {
          const source = { ...json(op.target?.sourcePricing), quantityBasis: 'RETAIL_UNITS', shopControl: { context, product: safeProduct }, importedBy: 'SHOPCONTROL_PRICE_SYNC_V1' };
          if (project && !op.isBase) {
            if (op.target) await db.query('UPDATE "PriceTier" SET price=$2,"sourcePricing"=$3,"priceObservedAt"=$4 WHERE id=$1', [op.tierId, op.price, source, observedAtSql]);
            else await db.query('INSERT INTO "PriceTier" (id,"productAtShopId",quantity,price,"packagingId","sourcePricing","priceObservedAt") VALUES ($1,$2,$3,$4,$5,$6,$7)', [op.tierId, parentId, op.quantity, op.price, op.packagingId, source, observedAtSql]);
          }
          if (project && op.isBase) {
            parentSource = { ...parentSource, ...source };
            await db.query('UPDATE "ProductAtShop" SET price=$2,"offerPrice"=NULL,"offerPriceSource"=NULL,"offerExpiryDate"=NULL,"priceObservedAt"=$3,"updatedAt"=now() WHERE id=$1', [parentId, op.price, observedAtSql]);
          }
          const currentSource = { source: 'SHOPCONTROL', context, barcode: canonical, quantity: op.quantity, product: safeProduct };
          await db.query(`INSERT INTO "SupplierCurrentPrice" (id,"shopId","productId","productAtShopId","priceTierId","configurationKey","pricingContextKey","regularPrice","supplierCurrentPrice","effectivePrice","sourcePricing","observedAt")
            VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8,$8,$9,$10)
            ON CONFLICT ("productAtShopId","configurationKey","pricingContextKey") DO UPDATE SET "supplierCurrentPrice"=EXCLUDED."supplierCurrentPrice","effectivePrice"=EXCLUDED."effectivePrice","regularPrice"=NULL,"promotionPrice"=NULL,"promotionId"=NULL,"validFrom"=NULL,"validUntil"=NULL,"sourcePricing"=EXCLUDED."sourcePricing","observedAt"=EXCLUDED."observedAt","updatedAt"=now(),revision="SupplierCurrentPrice".revision+CASE WHEN "SupplierCurrentPrice"."effectivePrice" IS DISTINCT FROM EXCLUDED."effectivePrice" THEN 1 ELSE 0 END`, [op.currentId, shopId, productId, parentId, op.tierId, op.configurationKey, contextKey, op.price, currentSource, observedAtSql]);
          if (op.changed) await db.query(`INSERT INTO "SupplierPriceHistory" (id,"currentPriceId","sourceKey","supplierCurrentPrice","effectivePrice",currency,"observedAt","recordKind","sourceReference") VALUES ($1,$2,$3,$4,$4,'GBP',$5,'SHOPCONTROL_CHANGE',$6)`, [randomUUID(), op.currentId, hash([runId, contextKey, productId, op.quantity]), op.price, observedAtSql, { source: 'SHOPCONTROL', runId, productId, shopId, supplier, branch: context.branch, barcode: canonical, quantity: op.quantity, previousPrice: money(op.previous), updatedPrice: op.price }]);
        }
        if (project) {
          parentSource.shopControl = { context, product: safeProduct };
          if (typeof product.outOfStock === 'boolean') await db.query('UPDATE "ProductAtShop" SET "outOfStock"=$2 WHERE id=$1', [parentId, product.outOfStock]);
        }
        parentSource.priceSyncReceipts = { ...json(parentSource.priceSyncReceipts), [receiptKey]: result };
        await db.query('UPDATE "ProductAtShop" SET "sourcePricing"=$2 WHERE id=$1', [parentId, parentSource]);
        commitSent = true;
        await db.query('COMMIT');
        return result;
      } catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        if (commitSent) throw fail('PRICE_SYNC_COMMIT_UNKNOWN', 'Database commit acknowledgement was lost; resume this run to reconcile its saved receipt.');
        throw error;
      } finally { db.release(); }
    },
    async completeRun({ runId, suppliers, branches }) {
      // Once every result is fsynced to the journal, the recovery receipts are
      // redundant. Remove only this completed run's receipts to bound row growth.
      for (const supplier of suppliers) {
        const context = { source: 'SHOPCONTROL', supplier, branch: branches[supplier] == null ? null : String(branches[supplier]) };
        const key = hash([runId, hash(context)]);
        await pool.query(`UPDATE "ProductAtShop" SET "sourcePricing"=jsonb_set("sourcePricing",'{priceSyncReceipts}',("sourcePricing"->'priceSyncReceipts')-$2::text)
          WHERE "shopId"=$1 AND ("sourcePricing"->'priceSyncReceipts') ? $2`, [shops[supplier].id, key]);
      }
    },
  };
}
