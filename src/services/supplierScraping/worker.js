import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { gtin } from '../productBarcodes.js';
import { database, transaction, getJob, log, stageRecords, syncBatch } from './store.js';
import { failure } from './core.js';
import { preflight, buildCommand, readProgress, loadRecords } from './adapters.js';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const jobRoot = () => path.resolve(process.env.SUPPLIER_SCRAPE_DATA_DIR || path.join(backend,'.private-supplier-scrapes'));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function claimJob(db, owner) {
  return transaction(db,async tx=>{
    const job=(await tx.query(`SELECT * FROM "SupplierScrapeJob" WHERE status='QUEUED' ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];
    if (!job) return null;
    return (await tx.query(`UPDATE "SupplierScrapeJob" SET status='RUNNING',"leaseOwner"=$2,"leaseUntil"=now()+interval '45 seconds',generation=generation+1,"updatedAt"=now(),error=NULL WHERE id=$1 RETURNING *`,[job.id,owner])).rows[0];
  });
}
export async function recoverJobs(db) {
  await db.query(`UPDATE "SupplierScrapeJob" SET "leaseOwner"=NULL,"leaseUntil"=NULL WHERE status IN ('PAUSED','INTERRUPTED','AUTH_REQUIRED','STOPPED') AND "leaseUntil"<now()`);
  const jobs=(await db.query(`UPDATE "SupplierScrapeJob" SET status=CASE WHEN status='STOP_REQUESTED' THEN 'STOP_REQUESTED' ELSE 'INTERRUPTED' END,
    "leaseOwner"=NULL,"leaseUntil"=NULL,"updatedAt"=now(),error='Worker interrupted. Resume from the saved checkpoint.'
    WHERE status IN ('RUNNING','PAUSE_REQUESTED','STOP_REQUESTED') AND "leaseUntil"<now() RETURNING id`)).rows;
  for(const job of jobs) await log(db,job.id,'Worker lease expired; the checkpoint is retained.','warning');
}
export async function finalizeStoppedJobs(db) {
  const job=await transaction(db,async tx=>{
    const candidate=(await tx.query(`SELECT id FROM "SupplierScrapeJob" WHERE status='STOP_REQUESTED' AND "leaseOwner" IS NULL FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];
    if(!candidate)return null;
    return (await tx.query(`UPDATE "SupplierScrapeJob" SET "leaseOwner"=$2,"leaseUntil"=now()+interval '5 minutes',generation=generation+1 WHERE id=$1 RETURNING *`,[candidate.id,randomUUID()])).rows[0];
  });
  if(!job)return;
  try{
    await stageRecords(db,job,await loadRecords(job.supplier,{jobDir:path.join(jobRoot(),job.id)}));
    await db.query(`UPDATE "SupplierScrapeJob" SET status='STOPPED',"leaseOwner"=NULL,"leaseUntil"=NULL,error=NULL,"updatedAt"=now() WHERE id=$1 AND "leaseOwner"=$2 AND generation=$3`,[job.id,job.leaseOwner,job.generation]);
    await log(db,job.id,'Stopped job checkpoint staged for review.');
  }catch{
    await db.query(`UPDATE "SupplierScrapeJob" SET status='INTERRUPTED',"leaseOwner"=NULL,"leaseUntil"=NULL,error='Could not stage the saved checkpoint. Resume to recover or inspect the worker files.' WHERE id=$1 AND "leaseOwner"=$2`,[job.id,job.leaseOwner]);
  }
}
export async function stageRetainedJob(db) {
  // Upgrade/recovery path for jobs saved before live staging was supported.
  // Claim only the staging lease; do not resume or change scraping controls.
  const job=await transaction(db,async tx=>{
    const candidate=(await tx.query(`SELECT id FROM "SupplierScrapeJob" WHERE status IN ('PAUSED','INTERRUPTED','AUTH_REQUIRED')
      AND "leaseOwner" IS NULL AND COALESCE(checkpoint->>'stagedGeneration','')<>generation::text
      ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];
    if(!candidate)return null;
    return (await tx.query(`UPDATE "SupplierScrapeJob" SET "leaseOwner"=$2,"leaseUntil"=now()+interval '5 minutes' WHERE id=$1 RETURNING *`,[candidate.id,randomUUID()])).rows[0];
  });
  if(!job)return;
  try{
    await stageRecords(db,job,await loadRecords(job.supplier,{jobDir:path.join(jobRoot(),job.id)}));
    await db.query(`UPDATE "SupplierScrapeJob" SET checkpoint=checkpoint || jsonb_build_object('stagedGeneration',generation),"leaseOwner"=NULL,"leaseUntil"=NULL WHERE id=$1 AND "leaseOwner"=$2 AND generation=$3`,[job.id,job.leaseOwner,job.generation]);
    await log(db,job.id,'Saved checkpoint results are available for review. Scraping remains paused or interrupted.');
  }catch{
    await db.query(`UPDATE "SupplierScrapeJob" SET checkpoint=checkpoint || jsonb_build_object('stagedGeneration',generation),"leaseOwner"=NULL,"leaseUntil"=NULL WHERE id=$1 AND "leaseOwner"=$2 AND generation=$3`,[job.id,job.leaseOwner,job.generation]);
    await log(db,job.id,'Saved checkpoint could not be staged. Resume to retry collection from the retained files.','warning');
  }
}
export async function runScrape(db,job,{isStopping=()=>false,spawnChild=spec=>{
  const child=fork(path.join(backend,'scripts/supplierScrapeChild.js'),[],{stdio:['ignore','ignore','ignore','ipc']});
  child.send(spec);return child;
},adapter={preflight,buildCommand,readProgress,loadRecords}}={}) {
  const jobDir=path.join(jobRoot(),job.id);
  let child,exited=false,exitCode,heartbeat;
  try {
    await fs.mkdir(jobDir,{recursive:true,mode:0o700});
    const ready=await adapter.preflight(job.supplier,{fresh:true});
    if(!ready.available) throw failure(ready.prerequisite || 'Supplier prerequisites are unavailable.');
    const barcodes=job.supplier==='DHAMECHA'?(await db.query(`SELECT p.barcode FROM "Product" p JOIN "ProductAtShop" s ON s."productId"=p.id WHERE s."shopId"=$1 AND p.barcode IS NOT NULL ORDER BY (p.barcode='5010511482313') DESC,p.id`,[job.shopId])).rows.map(r=>r.barcode).filter(value=>gtin(value)):[];
    const spec=await adapter.buildCommand(job.supplier,{jobDir,resume:job.generation>1,barcodes});
    child=spawnChild(spec);
    child.once('exit',code=>{exited=true;exitCode=code;});
    child.once('error',()=>{exited=true;exitCode=127;});
    await log(db,job.id,job.generation>1?'Resuming supplier scraper from its saved checkpoint.':'Supplier scraper started.');
    // A worker that loses DB ownership must stop fetching. The child supervisor
    // also stops on IPC disconnect if this process crashes outright.
    let heartbeatError=null;
    heartbeat=setInterval(()=>{
      db.query(`UPDATE "SupplierScrapeJob" SET "leaseUntil"=now()+interval '45 seconds' WHERE id=$1 AND "leaseOwner"=$2 AND generation=$3`,[job.id,job.leaseOwner,job.generation])
        .then(r=>{if(!r.rowCount)throw failure('Worker lease lost.');})
        .catch(error=>{heartbeatError=error; if(child?.connected)child.send({type:'stop'});});
    },5000);
    const staged=new Set((await db.query('SELECT "sourceKey" FROM "SupplierScrapeRecord" WHERE "jobId"=$1',[job.id])).rows.map(r=>r.sourceKey));
    const stageCheckpoint=async()=>{
      const records=(await adapter.loadRecords(job.supplier,{jobDir})).filter(r=>!r.sourceKey||!staged.has(r.sourceKey));
      await stageRecords(db,job,records);
      for(const record of records)if(record.sourceKey)staged.add(record.sourceKey);
    };
    let signalSent=false,lastCount=-1,lastLogAt=0,lastStageAt=0;const started=Date.now();let initialProcessed=null;
    while(!exited) {
      const current=await getJob(db,job.id);
      if(current.leaseOwner!==job.leaseOwner || current.generation!==job.generation) throw failure('Worker lease lost.');
      if((['PAUSE_REQUESTED','STOP_REQUESTED'].includes(current.status)||isStopping())&&!signalSent){
        child.send({type:'stop'});signalSent=true;
        if(isStopping()&&current.status==='RUNNING')await db.query(`UPDATE "SupplierScrapeJob" SET status='PAUSE_REQUESTED' WHERE id=$1 AND "leaseOwner"=$2`,[job.id,job.leaseOwner]);
        await log(db,job.id,'Waiting for the scraper to save its checkpoint and exit.');
      }
      const progress=await adapter.readProgress(job.supplier,{jobDir});
      const processed=progress.progress?.processed??((progress.progress?.success||0)+(progress.progress?.failed||0));
      initialProcessed??=processed;
      if(progress.progress?.total&&processed>initialProcessed&&Date.now()-started>10000){
        progress.progress.etaSeconds=Math.max(0,Math.round((progress.progress.total-processed)*(Date.now()-started)/1000/(processed-initialProcessed)));
      }
      if(processed!==lastCount&&Date.now()-lastLogAt>30000){
        await log(db,job.id,`${processed} observations processed; ${progress.progress?.failed||0} failed.`);lastCount=processed;lastLogAt=Date.now();
      }
      if(Date.now()-lastStageAt>=5000){await stageCheckpoint();lastStageAt=Date.now();}
      await db.query('UPDATE "SupplierScrapeJob" SET progress=progress || $2::jsonb,checkpoint=$3,"updatedAt"=now() WHERE id=$1 AND "leaseOwner"=$4 AND generation=$5',
        [job.id,progress.progress||{}, {jobDir,checkpointPath:progress.checkpointPath??null},job.leaseOwner,job.generation]);
      if(heartbeatError)throw heartbeatError;
      await delay(1500);
    }
    const current=await getJob(db,job.id), progress=await adapter.readProgress(job.supplier,{jobDir});
    let status=current.status==='PAUSE_REQUESTED'?'PAUSED':current.status==='STOP_REQUESTED'?'STOPPED':
      /auth|login/i.test(String(progress.stopReason||progress.stop_reason||progress.status))?'AUTH_REQUIRED':
      String(progress.status).toLowerCase()==='completed'?'COMPLETED':String(progress.status).toLowerCase()==='partial'||exitCode===0?'PARTIAL':'INTERRUPTED';
    await stageCheckpoint();
    const finalized=await db.query(`UPDATE "SupplierScrapeJob" SET status=CASE WHEN status='PAUSE_REQUESTED' THEN 'PAUSED' WHEN status='STOP_REQUESTED' THEN 'STOPPED' ELSE $2 END,progress=progress || $3::jsonb,"leaseOwner"=NULL,"leaseUntil"=NULL,
      "completedAt"=CASE WHEN $2 IN ('COMPLETED','PARTIAL') THEN now() ELSE "completedAt" END,"updatedAt"=now(),error=$4
      WHERE id=$1 AND "leaseOwner"=$5 AND generation=$6 RETURNING status`,[job.id,status,progress.progress||{},status==='FAILED'?'Scraper failed; inspect its prerequisite and retained checkpoint.':status==='AUTH_REQUIRED'?'Supplier login needs renewal on the worker.':status==='INTERRUPTED'?'The supplier app or connection interrupted the scrape. Open the supplier app and use Resume; saved observations are retained.':null,job.leaseOwner,job.generation]);
    if(finalized.rows[0])await log(db,job.id,`Scraper ${finalized.rows[0].status.toLowerCase().replaceAll('_',' ')}. Collected data is retained.`);
  } catch(error) {
    if(child?.connected)child.send({type:'stop'});
    // Do not release ownership until the child has actually exited.
    const deadline=Date.now()+25000;
    while(child&&!exited&&Date.now()<deadline)await delay(200);
    if(child&&!exited)child.disconnect();
    if(!child||exited)await stageRecords(db,job,await adapter.loadRecords(job.supplier,{jobDir})).catch(()=>{});
    await db.query(`UPDATE "SupplierScrapeJob" SET status='INTERRUPTED',error=$2,"leaseOwner"=NULL,"leaseUntil"=NULL,"updatedAt"=now()
      WHERE id=$1 AND "leaseOwner"=$3 AND generation=$4`,[job.id,error.status?error.message:'Scraper worker failed; checkpoint retained.',job.leaseOwner,job.generation]);
    await log(db,job.id,'Scraper worker interrupted. Data and checkpoint are retained for resume.','error');
  } finally {clearInterval(heartbeat);}
}

export async function publishOutbox(db) {
  // Cache invalidation is repeatable. Failure keeps the outbox row pending and
  // the UI reports that publication is outstanding rather than losing the event.
  const rows=(await db.query(`SELECT * FROM "SupplierPriceOutbox" WHERE status='PENDING' ORDER BY id LIMIT 10`)).rows;
  if(!rows.length)return;
  const [{default:cache},{default:lists}]=await Promise.all([import('../multiLayerCache.js'),import('../cacheService.js')]);
  for(const row of rows)try{
    await cache.invalidateGroup(`products-at-shop:${row.shopId}`);
    await cache.invalidateGroup(`shop-filters:${row.shopId}`);
    const linked=(await db.query(`SELECT DISTINCT l."listId" FROM "ListProduct" l JOIN "ProductAtShop" p ON p.id=l."productAtShopId" WHERE p."shopId"=$1 AND p."productId"=ANY($2::text[])`,[row.shopId,row.productIds])).rows;
    for(const list of linked)await lists.invalidateListDetail(list.listId);
    await db.query(`UPDATE "SupplierPriceOutbox" SET status='PUBLISHED',attempts=attempts+1,"updatedAt"=now(),error=NULL WHERE id=$1`,[row.id]);
  }catch{
    await db.query(`UPDATE "SupplierPriceOutbox" SET attempts=attempts+1,"updatedAt"=now(),error='Cache publication will be retried.' WHERE id=$1`,[row.id]);
    break; // Publish revisions in order; clients must not miss a late retry.
  }
}

export async function expirePrices(db) {
  return transaction(db,async tx=>{
    await tx.query("SET LOCAL paymi.supplier_sync='on'");
    const due=(await tx.query(`SELECT * FROM "SupplierCurrentPrice" WHERE "validUntil"<=now()
      AND "regularPrice" IS NOT NULL AND "effectivePrice" IS DISTINCT FROM "regularPrice" ORDER BY "validUntil" LIMIT 100`)).rows;
    for(const candidate of due){
      // Same lock order as manual edits and synchronization: compatibility
      // price first, normalized current second. Recheck after acquiring locks.
      const table=candidate.priceTierId?'PriceTier':'ProductAtShop', targetId=candidate.priceTierId||candidate.productAtShopId;
      const target=(await tx.query(`SELECT * FROM "${table}" WHERE id=$1 FOR UPDATE`,[targetId])).rows[0];
      const row=(await tx.query(`SELECT * FROM "SupplierCurrentPrice" WHERE id=$1 AND "validUntil"<=now() AND "regularPrice" IS NOT NULL
        AND "effectivePrice" IS DISTINCT FROM "regularPrice" FOR UPDATE`,[candidate.id])).rows[0];
      if(!row)continue;
      if(!target || (!row.manualOverride && (target.sourcePricing?.current?.currentPriceId!==row.id || (!row.priceTierId&&target.offerPriceSource!=='SUPPLIER_SYNC_CURRENT')))){
        await tx.query('UPDATE "SupplierCurrentPrice" SET "manualOverride"=true,"validUntil"=NULL WHERE id=$1',[row.id]);continue;
      }
      if(!row.manualOverride){
        const sourcePricing={...target.sourcePricing,current:{...target.sourcePricing.current,effectivePrice:row.regularPrice,promotionPrice:null}};
        if(row.priceTierId)await tx.query('UPDATE "PriceTier" SET price=$2,"sourcePricing"=$3 WHERE id=$1',[targetId,row.regularPrice,sourcePricing]);
        else await tx.query('UPDATE "ProductAtShop" SET "offerPrice"=$2,"sourcePricing"=$3 WHERE id=$1',[targetId,row.regularPrice,sourcePricing]);
      }
      await tx.query('UPDATE "SupplierCurrentPrice" SET "effectivePrice"="regularPrice","promotionPrice"=NULL,revision=revision+1,"updatedAt"=now() WHERE id=$1',[row.id]);
      await tx.query(`INSERT INTO "SupplierPriceHistory" (id,"currentPriceId","jobId","sourceKey","regularPrice","promotionPrice","supplierCurrentPrice","effectivePrice",currency,"promotionId","observedAt","recordKind","sourceReference")
        VALUES ($1,$2,$3,$4,$5,NULL,$6,$5,$7,$8,now(),'PROMOTION_EXPIRY',$9) ON CONFLICT DO NOTHING`,
        [randomUUID(),row.id,row.jobId,`expiry:${row.validUntil.toISOString()}`,row.regularPrice,row.supplierCurrentPrice,row.currency,row.promotionId,{validUntil:row.validUntil}]);
      await tx.query('INSERT INTO "SupplierPriceOutbox" ("jobId","shopId","productIds") VALUES ($1,$2,$3)',[row.jobId,row.shopId,JSON.stringify([row.productId])]);
    }
    return due.length;
  });
}

export function isTransientConnectionError(error) {
  // Keep this whitelist narrow: validation, constraints, query cancellation,
  // and serialization conflicts must still stop the approved import.
  return !error?.status && /^(ECONNRESET|ENETUNREACH|ETIMEDOUT|ECONNREFUSED|EPIPE|080[A-Z0-9]{2}|57P0[123])$/.test(error?.code || '');
}

export async function synchronizeJobBatch(db, job, runBatch = syncBatch) {
  try { return await runBatch(db, job.id); }
  catch (error) {
    if (isTransientConnectionError(error)) {
      // A disconnected transaction may have committed before its response
      // was lost. Keep the approved snapshot: the next batch selects only
      // still-eligible records, so already committed rows are not repeated.
      console.error('Supplier synchronization connection interrupted; retrying the approved batch.', { code: error.code });
      return { done: false, retry: true };
    }
    await db.query(`UPDATE "SupplierScrapeJob" SET "syncStatus"='FAILED',"syncError"=$2,status=CASE WHEN status='SYNCING' THEN 'PARTIAL' ELSE status END,"updatedAt"=now() WHERE id=$1 AND ("syncStatus"='RUNNING' OR status='SYNCING')`,[job.id,error.status?error.message:`Synchronization failed (${String(error.code||'UNKNOWN').replace(/[^A-Z0-9_]/g,'')}${error.constraint?' / '+String(error.constraint).replace(/[^A-Za-z0-9_]/g,''):''}). Committed batches are retained. Refresh matching to retry.`]);
    await log(db,job.id,'Synchronization stopped. Review the conflict before retrying.','error');
    return { done: true, failed: true };
  }
}

export async function runWorker(db=database()) {
  const owner=randomUUID(),running=new Map();let stopping=false;
  const stop=()=>{stopping=true;};process.once('SIGINT',stop);process.once('SIGTERM',stop);process.once('disconnect',stop);
  try{
    while(!stopping){
      try{
        await recoverJobs(db);
        await finalizeStoppedJobs(db);
        await stageRetainedJob(db);
        while(running.size<2){
          const job=await claimJob(db,owner);if(!job)break;
          const work=runScrape(db,job,{isStopping:()=>stopping})
            .catch(error=>console.error('Supplier scrape interrupted; retained checkpoint will recover after the lease expires.', {
              code:/^[A-Z0-9_]{2,40}$/.test(error.code||'')?error.code:'UNKNOWN',
            }))
            .finally(()=>running.delete(job.id));running.set(job.id,work);
        }
        const syncing=(await db.query(`SELECT id FROM "SupplierScrapeJob" WHERE "syncStatus"='RUNNING' OR status='SYNCING' ORDER BY "updatedAt" LIMIT 2`)).rows;
        for(const job of syncing)await synchronizeJobBatch(db,job);
        await expirePrices(db);
        await publishOutbox(db);
      }catch(error){console.error('Supplier worker cycle failed; retrying.', {code:/^[A-Z0-9_]{2,40}$/.test(error.code||'')?error.code:'UNKNOWN'});}
      await delay(2000);
    }
    await Promise.allSettled(running.values());
  }finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);process.removeListener('disconnect',stop);await db.end();}
}
