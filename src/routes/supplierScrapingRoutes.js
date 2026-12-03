import express from 'express';
import { randomUUID } from 'node:crypto';
import { isAdmin } from '../middleware/authware.js';
import { database, getJob, log, prepareReview, transaction } from '../services/supplierScraping/store.js';
import { suppliers, publicJob, commandTransition, failure } from '../services/supplierScraping/core.js';
import { preflight } from '../services/supplierScraping/adapters.js';
import { prepareDhamechaRuntime } from '../services/supplierScraping/dhamechaRuntime.js';
import { prepareBestwayRuntime } from '../services/supplierScraping/bestwayRuntime.js';
import { prepareActivehubRuntime } from '../services/supplierScraping/activehubRuntime.js';
import {recordDetail,editRecord,synchronizeRecord,publicReview} from '../services/supplierScraping/recordEditing.js';

import { supplierAccounts } from '../services/supplierScraping/accountConfig.js';
import { supplierRecovery } from '../services/supplierScraping/recovery.js';
import { withSupplierSession } from '../services/supplierScraping/sessionLock.js';

export function createSupplierScrapingRouter({ getDatabase=database, check=preflight, prepareDhamecha=prepareDhamechaRuntime, prepareBestway=prepareBestwayRuntime, prepareActivehub=prepareActivehubRuntime, accounts=supplierAccounts, exclusive=withSupplierSession }={}) {
const router = express.Router();
const unavailable = (key,ready) => Object.assign(failure(ready.prerequisite || 'Supplier prerequisites are unavailable.'), { recovery: supplierRecovery(key,ready) });
const activeJob = async (db,key) => (await db.query(`SELECT id,status FROM "SupplierScrapeJob" WHERE supplier=$1 AND status IN ('QUEUED','RUNNING','PAUSE_REQUESTED','PAUSED','STOP_REQUESTED','AUTH_REQUIRED','INTERRUPTED','SYNCING') LIMIT 1`,[key])).rows[0];
const prepare = key => ({ DHAMECHA: prepareDhamecha, BESTWAY: prepareBestway, COSTCUTTER: prepareActivehub })[key]();
router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
router.use(isAdmin); // Parent admin router authenticates every request.
const wrap = handler => async (req,res) => {
  try { await handler(req,res,getDatabase()); }
  catch(error) {
    const status = error.status || (error.code === '23505' ? 409 : 503);
    res.status(status).json({ ...(error.recovery?{recovery:error.recovery}:{}), ...(error.accountSaved?{accountSaved:true}:{}), error: error.status ? error.message : error.code === '23505' ? 'This supplier already has an active job.' : 'Supplier scraping is unavailable. Check the database migration and worker connection.' });
  }
};
const pageNumber = (v, fallback, max) => Math.min(max, Math.max(1, Number.parseInt(v,10) || fallback));
router.get('/suppliers', wrap(async (_req,res,db) => {
  const result = [];
  for (const [key,supplier] of Object.entries(suppliers)) {
    const ready = await check(key);
    const latestJob = (await db.query('SELECT * FROM "SupplierScrapeJob" WHERE supplier=$1 ORDER BY "createdAt" DESC LIMIT 1',[key])).rows[0];
    const last = (await db.query(`SELECT "completedAt" FROM "SupplierScrapeJob" WHERE supplier=$1 AND (status='COMPLETED' OR (status='SYNCED' AND progress->>'percent'='100')) ORDER BY "completedAt" DESC LIMIT 1`,[key])).rows[0];
    result.push({ ...supplier,shopId:supplier.id,available:ready.available,prerequisite:ready.prerequisite,recovery:supplierRecovery(key,ready),latestJob:publicJob(latestJob),lastSuccessfulScrape:last?.completedAt ?? null });
  }
  res.json({suppliers:result});
}));
router.get('/jobs', wrap(async (req,res,db) => {
  const key = req.query.supplier;
  if (!suppliers[key]) throw failure('Unknown supplier.',400);
  const jobs = (await db.query('SELECT * FROM "SupplierScrapeJob" WHERE supplier=$1 ORDER BY "createdAt" DESC LIMIT 20',[key])).rows;
  res.json({jobs:jobs.map(publicJob)});
}));
const startJob = async (db,key,userId) => {
  // Check before touching a supplier session: a second Start must never
  // interrupt the scraper attached to the existing job.
  const existing=await activeJob(db,key);
  if(existing)throw failure('This supplier already has an active job. Use Resume or Stop before starting another scrape.');
  const ready = await prepare(key);
  if (!ready.available) throw unavailable(key,ready);
  const job = await transaction(db,async tx => {
    const shop = (await tx.query('SELECT id,"shopType" FROM "Shop" WHERE id=$1',[suppliers[key].id])).rows[0];
    if (shop?.shopType !== 'WHOLESALE') throw failure('Existing supplier relationship could not be verified.');
    const result = (await tx.query(`INSERT INTO "SupplierScrapeJob" (id,supplier,"shopId",status,"createdBy") VALUES ($1,$2,$3,'QUEUED',$4) RETURNING *`,[randomUUID(),key,shop.id,userId])).rows[0];
    await log(tx,result.id,'Scrape queued. Results require admin review before synchronization.'); return result;
  });
  return job;
};
const resumeJob = async (db,id) => {
  const before=await getJob(db,id);
  commandTransition(before.status,'resume');
  const ready=await prepare(before.supplier);
  if(!ready.available)throw unavailable(before.supplier,ready);
  return transaction(db,async tx=>{
    const current=await getJob(tx,id,true);
    const status=commandTransition(current.status,'resume');
    const job=(await tx.query('UPDATE "SupplierScrapeJob" SET status=$2,command=$3,"updatedAt"=now() WHERE id=$1 RETURNING *',[id,status,'resume'])).rows[0];
    await log(tx,id,'Resume requested.');
    return job;
  });
};
router.post('/jobs', wrap(async (req,res,db) => {
  const key=req.body.supplier;
  if(!Object.hasOwn(suppliers,key))throw failure('Choose a supported supplier.',400);
  const job=await exclusive(db,key,()=>startJob(db,key,req.user.id));
  res.status(202).json({job:publicJob(job)});
}));
router.get('/suppliers/:key/account',wrap(async(req,res,db)=>{
  const key=req.params.key;
  if(!['BESTWAY','COSTCUTTER'].includes(key))throw failure('This supplier requires sign-in on its Android device.',400);
  const job=await activeJob(db,key);
  res.json({account:await accounts.account(key,job)});
}));
router.post('/suppliers/:key/account',wrap(async(req,res,db)=>{
  const key=req.params.key;
  if(!['BESTWAY','COSTCUTTER'].includes(key))throw failure('This supplier requires sign-in on its Android device.',400);
  const job=await exclusive(db,key,async()=>{
    const existing=await activeJob(db,key);
    if(existing && !['PAUSED','INTERRUPTED','AUTH_REQUIRED'].includes(existing.status))throw failure('Pause this supplier and wait for its worker to stop before updating account details.');
    if(existing){
      const current=await getJob(db,existing.id);
      if(current.leaseOwner && new Date(current.leaseUntil).getTime()>Date.now())throw failure('The supplier worker is still saving its checkpoint. Wait for it to finish before updating the account.');
    }
    await accounts.save(key,req.body,existing);
    try { return existing ? await resumeJob(db,existing.id) : await startJob(db,key,req.user.id); }
    catch(error){error.accountSaved=true;throw error;}
  });
  res.status(202).json({accountSaved:true,job:publicJob(job)});
}));
router.get('/jobs/:id', wrap(async (req,res,db) => {
  const job = await getJob(db,req.params.id);
  const logs = (await db.query('SELECT id,level,message,"createdAt" FROM "SupplierScrapeLog" WHERE "jobId"=$1 ORDER BY id DESC LIMIT 100',[job.id])).rows.reverse();
  const pending=(await db.query(`SELECT count(*)::int n FROM "SupplierPriceOutbox" WHERE "jobId"=$1 AND status='PENDING'`,[job.id])).rows[0].n;
  const counts=(await db.query(`SELECT count(*)::int "stagedCount",count(*) FILTER(WHERE review IS NULL)::int "unreviewedCount" FROM "SupplierScrapeRecord" WHERE "jobId"=$1`,[job.id])).rows[0];
  res.json({job:{...publicJob(job),...counts,cachePublicationPending:pending>0},logs});
}));
for (const command of ['pause','resume','stop']) router.post(`/jobs/:id/${command}`,wrap(async (req,res,db) => {
  if(command==='resume'){
    const before=await getJob(db,req.params.id);
    const job=await exclusive(db,before.supplier,()=>resumeJob(db,before.id));
    return res.json({job:publicJob(job)});
  }
  const job = await transaction(db,async tx => {
    const before = await getJob(tx,req.params.id,true);
    const status = commandTransition(before.status,command);
    const result = (await tx.query('UPDATE "SupplierScrapeJob" SET status=$2,command=$3,"updatedAt"=now() WHERE id=$1 RETURNING *',[before.id,status,command])).rows[0];
    await log(tx,before.id,`${command[0].toUpperCase()+command.slice(1)} requested.`); return result;
  });
  res.json({job:publicJob(job)});
}));
router.get('/jobs/:id/review',wrap(async (req,res,db) => {
  const status = req.query.status || null;
  if (status !== null && status !== 'BLOCKED') throw failure('Choose a supported review filter.',400);
  const job = await prepareReview(db,req.params.id);
  const limit=pageNumber(req.query.limit,50,100);
  const counts = (await db.query(`SELECT count(*)::int total,count(*) FILTER (WHERE review->>'status'='ELIGIBLE')::int eligible,
    count(*) FILTER (WHERE review->>'status'='BLOCKED')::int blocked,count(*) FILTER (WHERE review->>'status'='SYNCED')::int synced FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND (review->>'reviewToken'=$2 OR review->>'status'='SYNCED')`,[job.id,job.reviewToken])).rows[0];
  // Filtering changes the visible page only, never the approved snapshot or
  // the global synchronization counters. Clamp after a correction removes
  // the last blocked row on a page so the editor returns to a useful page.
  const total=status==='BLOCKED'?counts.blocked:counts.total;
  const page=Math.min(pageNumber(req.query.page,1,1000000),Math.max(1,Math.ceil(total/limit)));
  const rows = (await db.query(`SELECT review FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND (review->>'reviewToken'=$4 OR review->>'status'='SYNCED') AND ($5::text IS NULL OR review->>'status'=$5) ORDER BY id LIMIT $2 OFFSET $3`,[job.id,limit,(page-1)*limit,job.reviewToken,status])).rows.map(r=>r.review);
  const pending=(await db.query(`SELECT count(*)::int n FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND review IS NULL`,[job.id])).rows[0].n;
  // Matching internals and source evidence remain server-side; the UI receives
  // only the reviewable fields needed to choose the concrete synchronization.
  const publicRows=rows.map(publicReview);
  res.json({rows:publicRows,total,page,summary:{...job.review?.summary,...counts},pendingCount:pending,preparedAt:job.review?.preparedAt??null,syncStatus:job.syncStatus,
    reviewToken:counts.eligible && job.syncStatus!=='RUNNING' ? job.reviewToken : null});
}));
router.post('/jobs/:id/review/refresh',wrap(async (req,res,db) => {
  await transaction(db,async tx => {
    const locked=(await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) locked',[`supplier-review:${req.params.id}`])).rows[0].locked;
    if(!locked)throw failure('A review is being prepared. Retry when it finishes.');
    const job=await getJob(tx,req.params.id,true);
    if (job.syncStatus==='RUNNING' || job.status==='SYNCING') throw failure('Wait for the approved synchronization to finish before including new results.');
    // Committed rows remain immutable; a refresh only replans remaining rows.
    await tx.query(`UPDATE "SupplierScrapeRecord" SET review=NULL WHERE "jobId"=$1 AND COALESCE(review->>'status','')!='SYNCED'`,[job.id]);
    await tx.query('UPDATE "SupplierScrapeJob" SET "reviewToken"=NULL,review=NULL,"syncStatus"=\'IDLE\',"syncError"=NULL WHERE id=$1',[job.id]);
  });
  res.json({success:true});
}));
router.post('/jobs/:id/sync',wrap(async (req,res,db) => {
  const job=await transaction(db,async tx=>{
    const current=await getJob(tx,req.params.id,true);
    if (!req.body.reviewToken || req.body.reviewToken!==current.reviewToken) throw failure('Review the current staged prices before synchronizing.');
    if (current.approvedReviewToken===req.body.reviewToken && (current.syncStatus==='RUNNING'||(current.syncStatus==='COMPLETED'&&!current.syncRecordIds))) return current;
    if (current.syncStatus==='RUNNING' || current.status==='SYNCING') throw failure('A reviewed synchronization is already running.');
    if (current.syncStatus==='FAILED') throw failure('Refresh the review after the synchronization conflict before trying again.');
    const count=(await tx.query(`SELECT count(*)::int n FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND review->>'status'='ELIGIBLE' AND review->>'reviewToken'=$2`,[current.id,current.reviewToken])).rows[0].n;
    if (!count) throw failure('No verified existing price configurations are ready to synchronize.');
    const result=(await tx.query(`UPDATE "SupplierScrapeJob" SET "syncStatus"='RUNNING',"approvedReviewToken"="reviewToken","syncError"=NULL,"syncRecordIds"=NULL,"updatedAt"=now() WHERE id=$1 RETURNING *`,[current.id])).rows[0];
    await log(tx,current.id,`Admin confirmed ${count} reviewed price observations for synchronization.`); return result;
  });
  res.status(202).json({job:publicJob(job),synced:job.progress?.synced||0});
}));
router.get('/jobs/:id/records/:recordId',wrap(async(req,res,db)=>res.json({record:await recordDetail(db,req.params.id,req.params.recordId)})));
router.post('/jobs/:id/records/:recordId/edit',wrap(async(req,res,db)=>res.json(await editRecord(db,req.params.id,req.params.recordId,req.body,req.user.id))));
router.post('/jobs/:id/records/:recordId/sync',wrap(async(req,res,db)=>res.status(202).json(await synchronizeRecord(db,req.params.id,req.params.recordId,req.body))));
return router;
}
export default createSupplierScrapingRouter();
