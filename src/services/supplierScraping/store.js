import pg from 'pg';
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { randomUUID } from 'node:crypto';
import { barcodeAliases } from '../productBarcodes.js';
import { effectiveRecord } from './corrections.js';
import { digest, failure, suppliers, pricingFingerprint, parentConfigurationFingerprint, reviewRecords, reviewSummary } from './core.js';

pg.types.setTypeParser(1114, value => new Date(value.replace(' ', 'T') + 'Z'));
let pool;
export function database() {
  // Match the existing price-sync connection setup. Node's 250ms default
  // abandons reachable remote database addresses on this worker's network.
  setDefaultAutoSelectFamilyAttemptTimeout(Math.max(3000,getDefaultAutoSelectFamilyAttemptTimeout()));
  if (!pool) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 30000, statement_timeout: 30000, options: '-c timezone=UTC' });
    // pg evicts a disconnected idle client before emitting this event. Handle
    // it without terminating the API or its worker; the next query reconnects.
    pool.on('error', error => console.error('Supplier database idle connection lost; reconnecting.', {
      code: /^[A-Z0-9_]{2,40}$/.test(error.code || '') ? error.code : 'UNKNOWN',
    }));
  }
  return pool;
}
export async function transaction(db, action) {
  const client = db.connect ? await db.connect() : db;
  let connectionError, rollbackError;
  // Checked-out pg clients no longer have the pool's idle error listener.
  // Their socket errors also reject queries, but an unhandled error event
  // would still crash the process before the transaction can unwind.
  const onError = error => { connectionError ||= error; };
  client.on?.('error', onError);
  try {
    await client.query('BEGIN');
    const result = await action(client);
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { if (!connectionError) await client.query('ROLLBACK'); }
    catch (failure) { rollbackError = failure; }
    // Keep the actual operation error, including its constraint/code, even
    // when a disconnected socket prevents the rollback from being sent.
    throw error;
  } finally {
    client.removeListener?.('error', onError);
    client.release?.(connectionError || rollbackError);
  }
}
export const log = (db, jobId, message, level = 'info') => db.query('INSERT INTO "SupplierScrapeLog" ("jobId",level,message) VALUES ($1,$2,$3)', [jobId, level, message]);
export async function getJob(db, id, lock = false) {
  const row = (await db.query(`SELECT * FROM "SupplierScrapeJob" WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!row) throw failure('Scraping job not found.', 404);
  return row;
}
export async function loadState(db, supplier, records) {
  const aliases = [...new Set(records.flatMap(r => [...barcodeAliases(r.barcode),...barcodeAliases(r.caseBarcode)]).filter(Boolean))];
  // One bounded indexed lookup per review batch avoids six network round trips
  // for every group of products. Preserve pg's Decimal and timestamp types so
  // reviewed fingerprints compare exactly with locked rows at synchronization.
  const state=(await db.query(`WITH products AS (SELECT id,title,barcode,"caseBarcode","packetSize",rrp FROM "Product" WHERE id IN (
    SELECT id FROM "Product" WHERE barcode=ANY($1::text[]) UNION SELECT id FROM "Product" WHERE "caseBarcode"=ANY($1::text[])
    UNION SELECT "productId" FROM "ProductPackaging" WHERE "caseGtin"=ANY($1::text[]) OR "caseBarcode"=ANY($1::text[]))),
    prices AS (SELECT * FROM "ProductAtShop" WHERE "shopId"=$2 AND "productId" IN (SELECT id FROM products))
    SELECT COALESCE((SELECT jsonb_agg(p) FROM products p),'[]') products,
      COALESCE((SELECT jsonb_agg(s) FROM (SELECT id,name,"shopType" FROM "Shop" WHERE id=$2) s),'[]') shops,
      COALESCE((SELECT jsonb_agg(p) FROM (SELECT id,"productId","caseGtin","caseBarcode","unitsPerCase","packageSizeKey","packageSize",packing,source FROM "ProductPackaging" WHERE "productId" IN (SELECT id FROM products)) p),'[]') packaging,
      COALESCE((SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('price',p.price::text,'offerPrice',p."offerPrice"::text)) FROM prices p),'[]') prices,
      COALESCE((SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('price',t.price::text)) FROM "PriceTier" t WHERE "productAtShopId" IN (SELECT id FROM prices)),'[]') tiers`,[aliases,suppliers[supplier].id])).rows[0];
  for(const row of [...state.prices,...state.tiers])for(const key of ['updatedAt','priceObservedAt','offerExpiryDate','createdAt'])
    if(typeof row[key]==='string')row[key]=new Date(/[zZ]|[+-]\d\d:\d\d$/.test(row[key])?row[key]:row[key]+'Z');
  return {...state,promotions:[]};
}

export async function stageRecords(db, job, records) {
  for (let i = 0; i < records.length; i += 500) await transaction(db, async tx => {
    const owner = await getJob(tx, job.id, true);
    if (owner.leaseOwner !== job.leaseOwner || owner.generation !== job.generation) throw failure('Worker lease lost.');
    const batch=records.slice(i,i+500).map(record=>{
      const sourceKey = record.sourceKey || digest([record.sourceProductId, record.barcode, record.units, record.observedAt, record.ref]);
      const {source,...normalized}=record;
      return {id:randomUUID(),sourceKey,source:source??record.evidence??{},normalized:{...normalized,sourceKey}};
    });
    await tx.query(`INSERT INTO "SupplierScrapeRecord" (id,"jobId","sourceKey",source,normalized)
      SELECT r.id,$1,r."sourceKey",r.source,r.normalized FROM jsonb_to_recordset($2::jsonb) AS r(id text,"sourceKey" text,source jsonb,normalized jsonb)
      ON CONFLICT ("jobId","sourceKey") DO NOTHING`,[job.id,JSON.stringify(batch)]);
  });
}

export async function prepareReview(db, id) {
  return transaction(db, async tx => {
    const locked=(await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) locked',[`supplier-review:${id}`])).rows[0].locked;
    if(!locked)throw failure('A review is being prepared. Retry when it finishes.');
    const job = await getJob(tx, id);
    if (job.reviewToken && (job.review?.mappingVersion==='supplier-scraping-v3'||job.syncStatus==='RUNNING')) return job;
    if (job.syncStatus === 'RUNNING' || job.status === 'SYNCING') throw failure('Wait for the approved synchronization to finish before preparing another review.');
    const token = randomUUID();
    // Keep all variants of a barcode together during matching. Input is staged
    // once per run; SQL and writes are bounded, not the master catalogue.
    const stored = (await tx.query(`SELECT id,normalized-'source' AS normalized,"sourceKey",corrections,"editVersion" FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND COALESCE(review->>'status','')!='SYNCED' ORDER BY id`, [id])).rows;
    const groups = new Map();
    for (const row of stored) {
      const effective=effectiveRecord(row);
      const key = effective.code || effective.barcode || row.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(effective);
    }
    let batch = [], reviews = [];
    const flush = async () => {
      if (!batch.length) return;
      const result = reviewRecords(job.supplier, batch, await loadState(tx, job.supplier, batch));
      await tx.query(`UPDATE "SupplierScrapeRecord" r SET review=v.review FROM jsonb_to_recordset($1::jsonb) AS v(id text,review jsonb) WHERE r.id=v.id`,
        [JSON.stringify(result.map(review=>({id:review.id,review:{...review,reviewToken:token}})))]);
      reviews.push(...result); batch = [];
    };
    for (const group of groups.values()) { batch.push(...group); if (batch.length >= 1000) await flush(); }
    await flush();
    const synced=(await tx.query(`SELECT count(*)::int n FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND review->>'status'='SYNCED'`,[id])).rows[0].n;
    const summary = reviewSummary(reviews);summary.total+=synced;summary.synced=synced;
    return (await tx.query('UPDATE "SupplierScrapeJob" SET "reviewToken"=$2,review=$3,"syncStatus"=\'IDLE\',"syncError"=NULL,"syncRecordIds"=NULL,"updatedAt"=now() WHERE id=$1 RETURNING *', [id, token, { summary, preparedAt: new Date().toISOString(),mappingVersion:'supplier-scraping-v3' }])).rows[0];
  });
}

export async function syncBatch(db, id) {
  return transaction(db, async tx => {
    await tx.query("SET LOCAL paymi.supplier_sync='on'");
    // Serialize synchronization workers independently of the scraper lease.
    // Holding the job row throughout price writes would block heartbeats and
    // live staging on remote databases. Review refresh is barred while RUNNING.
    const claim=(await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) locked',[`supplier-sync:${id}`])).rows[0];
    if(!claim.locked)return {done:false,busy:true};
    const job = await getJob(tx, id);
    if (job.syncStatus !== 'RUNNING' && job.status !== 'SYNCING') return { done: true };
    const token = job.approvedReviewToken || job.reviewToken; // legacy approved terminal jobs
    if (!token) throw failure('The approved review snapshot is missing. Refresh the review.');
    const rows = (await tx.query(`SELECT id,"sourceKey",jsonb_set(normalized-'source','{evidence}',COALESCE(normalized->'evidence','{}')-'rawPricing'-'rawPackaging') AS normalized,jsonb_set(review,'{metadata}',COALESCE(review->'metadata','{}')-'rawPricing'-'rawPackaging') AS review,corrections,"editVersion" FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND review->>'status'='ELIGIBLE' AND review->>'reviewToken'=$2 AND ($3::jsonb IS NULL OR $3::jsonb ? id) ORDER BY CASE WHEN review->>'createAssociation'='true' THEN 0 ELSE 1 END,review->>'productAtShopId',id LIMIT 500 FOR UPDATE`, [id, token,job.syncRecordIds?JSON.stringify(job.syncRecordIds):null])).rows;
    if (!rows.length) {
      await tx.query(`UPDATE "SupplierScrapeJob" SET "syncStatus"='COMPLETED',"syncError"=NULL,
        status=CASE WHEN status IN ('COMPLETED','PARTIAL','STOPPED','FAILED','SYNCING') AND NOT EXISTS
          (SELECT 1 FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND COALESCE(review->>'status','')!='SYNCED') THEN 'SYNCED'
          WHEN status='SYNCING' THEN 'PARTIAL' ELSE status END,"syncedAt"=now(),"updatedAt"=now() WHERE id=$1`, [id]);
      await log(tx, id, 'Reviewed synchronization completed.'); return { done: true };
    }
    const {applyReviewedBatch}=await import('./syncWriter.js');
    return applyReviewedBatch(tx,job,rows);
  });
}
