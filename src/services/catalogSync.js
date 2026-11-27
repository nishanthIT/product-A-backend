import { database } from './supplierScraping/store.js';
import { canReadPendingProducts, USER_SUBMITTED_PENDING_CATEGORY } from './newProductPermissions.js';
import { presentCatalogueProduct, presentCatalogueIdentity, catalogProjection } from './cataloguePresentation.js';
import { presentSupplierPrice } from './supplierPricing.js';
import { removeIndexedProduct } from './productSearchService.js';

export const catalogDatabase = database;

// Requested only by the cache inspector, never on the startup/scan path or
// once per download page. Apply the same pending-product visibility as sync.
export async function catalogStatus(db, user) {
  const result = await db.query(`SELECT count(*)::int AS "totalProducts" FROM "Product"
    WHERE $1::boolean OR category IS DISTINCT FROM $2`, [canReadPendingProducts(user), USER_SUBMITTED_PENDING_CATEGORY]);
  return { totalProducts: result.rows[0].totalProducts, serverTime: new Date().toISOString() };
}
const fail = (message, status = 400, code) => Object.assign(new Error(message), { status, code });
export function parseCursor(value = '0') {
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n) throw fail('Invalid catalog cursor');
  return value;
}
export function parseDays(value = 90) {
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > 3650) throw fail('Unused period must be between 1 and 3650 days');
  return Number(value);
}
export function parseIds(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 500 || value.some(id => typeof id !== 'string' || !id || id.length > 200)) throw fail('Provide 1 to 500 product IDs');
  return [...new Set(value)].sort();
}
async function withTransaction(db, action, isolation = '') {
  const client = await db.connect();
  try {
    await client.query(`BEGIN ${isolation}`);
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

// A barcode response can project a case price. Cache this canonical unit/base
// payload separately, without match-specific fields, to keep later unit scans correct.
export function presentSyncProduct(p) {
  const result = {
    ...presentCatalogueProduct(p), rrp: p.rrp == null ? null : Number(p.rrp),
    shops: p.shops.map(s => ({
      ...presentSupplierPrice(s), outOfStock: s.outOfStock,
      card_aiel_number: s.card_aiel_number, locationCode: s.locationCode,
      // Enough public price input to recalculate expiry while offline.
      priceInput: {
        price: Number(s.price), offerPrice: s.offerPrice == null ? null : Number(s.offerPrice),
        offerPriceSource: s.offerPriceSource, promotion: s.sourcePricing?.promotion === true,
        offerExpiryDate: s.offerExpiryDate, unitsPerPack: s.unitsPerPack, packagingId: s.packagingId, pricedUnitSize: s.pricedUnitSize,
        priceObservedAt: s.priceObservedAt, current: s.sourcePricing?.current ? {
          effectivePrice: s.sourcePricing.current.effectivePrice, regularPrice: s.sourcePricing.current.regularPrice,
          promotionPrice: s.sourcePricing.current.promotionPrice, validFrom: s.sourcePricing.current.validFrom, validUntil: s.sourcePricing.current.validUntil,
        } : null,
      },
    })),
    ...(p.bundles !== undefined && { bundles: p.bundles }),
  };
  delete result.matchedPackaging;
  delete result.barcodeMatchType;
  return result;
}

// Hydration runs in the same snapshot as the revisions. Product images are URL
// metadata only; supplier provenance/account/depot information is never exported.
export async function catalogPage(db, user, { cursor = '0', limit = 250, visibility, projection = 'full' } = {}) {
  cursor = parseCursor(cursor);
  projection = catalogProjection(projection);
  const currentVisibility = canReadPendingProducts(user) ? 'all' : 'approved';
  if (visibility !== undefined && visibility !== currentVisibility) throw fail('Catalog visibility changed. Reset the local catalog.', 409, 'CATALOG_RESET_REQUIRED');
  limit = Number(limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw fail('Page size must be between 1 and 500');
  return withTransaction(db, async tx => {
    const head = (await tx.query('SELECT revision::text FROM "CatalogRevision" WHERE id=1')).rows[0];
    if (!head) throw fail('Catalog synchronization is not initialized', 503);
    if (BigInt(cursor) > BigInt(head.revision)) throw fail('Catalog cursor is from a newer database. Reset the local catalog.', 409, 'CATALOG_RESET_REQUIRED');
    const versions = (await tx.query('SELECT "productId",revision::text,deleted FROM "CatalogProductVersion" WHERE revision>$1::bigint ORDER BY "CatalogProductVersion".revision LIMIT $2', [cursor, limit + 1])).rows;
    const page = versions.slice(0, limit);
    const identitySql = `SELECT p.id,p.title,p."caseSize",p."packetSize",p.barcode,p.img,p."retailSize",p."caseBarcode",p.category,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id',k.id,'productId',k."productId",'caseBarcode',k."caseBarcode",'caseGtin',k."caseGtin",'unitsPerCase',k."unitsPerCase",'packageSize',k."packageSize") ORDER BY k."caseGtin")
        FROM "ProductPackaging" k WHERE k."productId"=p.id),'[]') AS "packagingConfigurations"
      FROM "Product" p WHERE p.id=ANY($1::text[])`;
    const fullSql = `SELECT p.*,
      COALESCE((SELECT jsonb_agg(k ORDER BY k."caseGtin") FROM "ProductPackaging" k WHERE k."productId"=p.id),'[]') AS "packagingConfigurations",
      COALESCE((SELECT jsonb_agg(to_jsonb(s) || jsonb_build_object('shop',jsonb_build_object('id',h.id,'name',h.name,'address',h.address),
        'priceTiers',COALESCE((SELECT jsonb_agg(t ORDER BY t.quantity) FROM "PriceTier" t WHERE t."productAtShopId"=s.id),'[]')))
        FROM "ProductAtShop" s JOIN "Shop" h ON h.id=s."shopId" WHERE s."productId"=p.id AND h."shopType"='WHOLESALE'),'[]') AS shops,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id',b.id,'name',b.name,'description',b.description,'shopId',b."shopId",'promotionType',b."promotionType",'startDate',b."startDate",'endDate',b."endDate",'isActive',b."isActive",
        'buyItems',(SELECT jsonb_agg(jsonb_build_object('productId',i."productId",'quantity',i.quantity,'productName',bp.title,'productBarcode',bp.barcode,'productImage',bp.img)) FROM "BundlePromotionBuyItem" i JOIN "Product" bp ON bp.id=i."productId" WHERE i."bundlePromotionId"=b.id),
        'getItems',(SELECT jsonb_agg(jsonb_build_object('productId',i."productId",'quantity',i.quantity,'productName',bp.title,'productBarcode',bp.barcode,'productImage',bp.img)) FROM "BundlePromotionGetItem" i JOIN "Product" bp ON bp.id=i."productId" WHERE i."bundlePromotionId"=b.id)))
        FROM "BundlePromotion" b JOIN "Shop" h ON h.id=b."shopId" WHERE h."shopType"='WHOLESALE' AND EXISTS(SELECT 1 FROM "BundlePromotionBuyItem" i WHERE i."bundlePromotionId"=b.id AND i."productId"=p.id)),'[]') AS bundles
      FROM "Product" p WHERE p.id=ANY($1::text[])`;
    const products = page.length ? (await tx.query(projection === 'identity' ? identitySql : fullSql, [page.filter(v => !v.deleted).map(v => v.productId)])).rows : [];
    const byId = new Map(products.map(p => [p.id, p]));
    const changes = page.map(row => {
      const p = byId.get(row.productId);
      const deleted = row.deleted || !p || (!canReadPendingProducts(user) && p.category === USER_SUBMITTED_PENDING_CATEGORY);
      return {
        productId: row.productId, version: row.revision, deleted,
        ...(!deleted && { product: {
          ...(projection === 'identity' ? presentCatalogueIdentity(p, { canonical: true }) : presentSyncProduct(p)),
        } }),
      };
    });
    return { changes, nextCursor: page.at(-1)?.revision ?? head.revision, hasMore: versions.length > limit, visibility: currentVisibility, projection, serverTime: new Date().toISOString() };
  }, 'ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

export async function recordCatalogUsage(db, ids) {
  ids = parseIds(ids);
  await db.query(`INSERT INTO "ProductUsage"("productId","lastUsedAt") SELECT id,clock_timestamp() FROM "Product" WHERE id=ANY($1::text[])
    ON CONFLICT("productId") DO UPDATE SET "lastUsedAt"=EXCLUDED."lastUsedAt"
    WHERE "ProductUsage"."lastUsedAt" IS NULL OR "ProductUsage"."lastUsedAt" < now()-interval '1 hour'`, [ids]);
  return { accepted: true };
}

export async function unusedProducts(db, { days = 90, search = '', page = 1, limit = 50 } = {}) {
  days = parseDays(days); page = Number(page); limit = Number(limit);
  if (!Number.isInteger(page) || page < 1 || page > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100 || typeof search !== 'string' || search.length > 200) throw fail('Invalid unused product filters');
  const params = [days, `%${search.replace(/[\\%_]/g, '\\$&')}%`];
  const where = `FROM "Product" p JOIN "ProductUsage" u ON u."productId"=p.id
    WHERE COALESCE(u."lastUsedAt",u."createdAt") < now()-($1::int * interval '1 day')
    AND (p.title ILIKE $2 OR p.barcode ILIKE $2 OR p."caseBarcode" ILIKE $2)`;
  const [count, found] = await Promise.all([
    db.query(`SELECT count(*)::int total ${where}`, params),
    db.query(`SELECT p.id,p.title,p.barcode,p."caseBarcode",u."lastUsedAt",u."createdAt",paymi_catalog_protection(p.id) AS "protectionReasons" ${where}
      ORDER BY COALESCE(u."lastUsedAt",u."createdAt"),p.id LIMIT $3 OFFSET $4`, [...params, limit, (page - 1) * limit]),
  ]);
  const total = count.rows[0].total;
  return { products: found.rows.map(row => ({ ...row, protected: row.protectionReasons.length > 0 })), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export async function deleteUnusedProducts(db, productIds, { days = null } = {}) {
  const ids = parseIds(productIds);
  if (days !== null) days = parseDays(days);
  const result = await withTransaction(db, async tx => {
    await tx.query('SELECT id FROM "CatalogRevision" WHERE id=1 FOR UPDATE');
    const deletedIds = [], skipped = [];
    // Sort and lock in a consistent order; list FK inserts cannot race the checks.
    for (const id of ids) {
      const product = (await tx.query('SELECT id FROM "Product" WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!product) { skipped.push({ id, reason: 'Product no longer exists' }); continue; }
      await tx.query('SELECT id FROM "ProductAtShop" WHERE "productId"=$1 ORDER BY id FOR UPDATE', [id]);
      const usage = (await tx.query(`SELECT COALESCE("lastUsedAt","createdAt") < now()-($2::int*interval '1 day') eligible FROM "ProductUsage" WHERE "productId"=$1 FOR UPDATE`, [id, days ?? 0])).rows[0];
      if (days !== null && !usage?.eligible) { skipped.push({ id, reason: 'Product was recently used or its observation period is too short' }); continue; }
      const reasons = (await tx.query('SELECT paymi_catalog_protection($1) reasons', [id])).rows[0].reasons;
      if (reasons.length) { skipped.push({ id, reason: `Protected by ${reasons.join(', ')}` }); continue; }
      // Own disposable supplier rows may be removed. Historical/list references
      // were checked above and are never deleted by cleanup.
      await tx.query('DELETE FROM "ProductAtShop" WHERE "productId"=$1', [id]);
      await tx.query('DELETE FROM "Product" WHERE id=$1', [id]);
      deletedIds.push(id);
    }
    return { deletedIds, skipped };
  });
  result.deletedIds.forEach(removeIndexedProduct);
  return result;
}
