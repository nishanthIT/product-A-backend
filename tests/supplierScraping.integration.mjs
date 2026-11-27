import { before,after,test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { transaction,stageRecords,prepareReview,syncBatch } from '../src/services/supplierScraping/store.js';
import { claimJob,recoverJobs,runScrape,expirePrices,finalizeStoppedJobs } from '../src/services/supplierScraping/worker.js';
import { suppliers } from '../src/services/supplierScraping/core.js';
import { normalizeBestway } from '../src/services/supplierScraping/adapters.js';
import express from 'express';
import supplierRoutes, {createSupplierScrapingRouter} from '../src/routes/supplierScrapingRoutes.js';
const url=process.env.SUPPLIER_TEST_DATABASE_URL;
if(!url||!['localhost','127.0.0.1'].includes(new URL(url).hostname)||!/test/.test(new URL(url).pathname))throw new Error('A disposable local SUPPLIER_TEST_DATABASE_URL is required.');
const db=new pg.Pool({connectionString:url,options:'-c timezone=UTC'});
process.env.DATABASE_URL=url;
before(async()=>{
  // A fresh dedicated schema means this test never resets application tables.
  const existing=(await db.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public'`)).rows[0].n;
  assert.equal(existing,0,'Use an empty disposable test database');
  await db.query(`CREATE TABLE "Shop"(id text PRIMARY KEY,name text,"shopType" text);
    CREATE TABLE "Product"(id text PRIMARY KEY,title text,barcode text UNIQUE,"caseBarcode" text,"packetSize" text,rrp numeric);
    CREATE TABLE "ProductPackaging"(id text PRIMARY KEY,"productId" text,"caseGtin" text,"caseBarcode" text,"unitsPerCase" int,"packageSizeKey" text,"packageSize" text,packing text,source text,"sourceReferences" jsonb,CHECK (("caseBarcode" IS NULL)=("caseGtin" IS NULL)));
    CREATE UNIQUE INDEX packaging_unbarcoded ON "ProductPackaging"("productId","unitsPerCase","packageSizeKey") WHERE "caseGtin" IS NULL;
    CREATE UNIQUE INDEX packaging_case ON "ProductPackaging"("caseGtin");
    CREATE TABLE "ProductAtShop"(id text PRIMARY KEY,"shopId" text,"productId" text,price numeric,"offerPrice" numeric,"offerPriceSource" text,"offerExpiryDate" timestamp,"unitsPerPack" int,"packagingId" text,"pricedUnitSize" text,"sourcePricing" jsonb,"priceObservedAt" timestamp,"updatedAt" timestamp,"inHandStock" int,UNIQUE("shopId","productId"),CONSTRAINT "ProductAtShop_offerPriceSource_supported" CHECK ("offerPriceSource" IS NULL OR "offerPriceSource"='DHAMECHA_CURRENT'));
    CREATE TABLE "PriceTier"(id text PRIMARY KEY,"productAtShopId" text,quantity int,price numeric,"packagingId" text,"sourcePricing" jsonb,"priceObservedAt" timestamp,UNIQUE("productAtShopId",quantity));
    CREATE TABLE "ListProduct"(id text PRIMARY KEY,"productAtShopId" text,"listId" text);
    CREATE TABLE _prisma_migrations(id text PRIMARY KEY,checksum text,migration_name text,started_at timestamp,finished_at timestamp,applied_steps_count int,rolled_back_at timestamp);`);
  const migrate=args=>JSON.parse(execFileSync(process.execPath,['scripts/migrateSupplierScraping.js',...args],{env:{...process.env,DATABASE_URL:url},encoding:'utf8'}));
  assert.equal(migrate([]).appliedNow,false);
  assert.equal((await db.query(`SELECT to_regclass('public."SupplierScrapeJob"') IS NULL absent`)).rows[0].absent,true);
  assert.equal(migrate(['--apply']).appliedNow,true);assert.equal(migrate(['--apply']).appliedNow,false);
  assert.equal(migrate(['--live-review']).appliedNow,false);
  assert.equal(migrate(['--live-review','--apply']).appliedNow,true);
  assert.equal(migrate(['--live-review','--apply']).appliedNow,false);
  assert.equal(migrate(['--catalogue-sync']).appliedNow,false);
  assert.equal(migrate(['--catalogue-sync','--apply']).appliedNow,true);
  assert.equal(migrate(['--catalogue-sync','--apply']).appliedNow,false);
  for(const s of Object.values(suppliers))await db.query('INSERT INTO "Shop" VALUES($1,$2,$3)',[s.id,s.key==='BESTWAY'?'Bestway':s.name,'WHOLESALE']);
  await db.query(`INSERT INTO "Product"(id,title,barcode,"packetSize") VALUES('p','Product','5010511482313','120g');
    INSERT INTO "ProductAtShop"(id,"shopId","productId",price,"unitsPerPack","updatedAt","inHandStock") VALUES('pas','${suppliers.BESTWAY.id}','p',9,1,'2026-01-01',17);
    INSERT INTO "ListProduct" VALUES('lp','pas','list');`);
});
after(()=>db.end());
async function job(){
  const id=randomUUID();return(await db.query(`INSERT INTO "SupplierScrapeJob"(id,supplier,"shopId",status,"leaseOwner",generation) VALUES($1,'BESTWAY',$2,'RUNNING','test',1) RETURNING *`,[id,suppliers.BESTWAY.id])).rows[0];
}
const source=(price='8.49',observed='2026-11-14T00:00:00Z')=>normalizeBestway({product_code:'123',sku:'123-1',name:'Source',barcode:'5010511482313',pack_size:'120g',pack_display:'120g × 1',units_per_priced_pack:1,wholesale_price:price,currency:'GBP',observed_at_utc:observed,price_fields:[{label:'prodprom',text:'Promotion ends 8th Oct'}]}, {depot:'810'});
test('real transactions stage/review/sync with unknown regular, append-only history and replay protection',async()=>{
  const j=await job();await stageRecords(db,j,[source(),source()]);
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierScrapeRecord"')).rows[0].n,1);
  assert.equal(Number((await db.query('SELECT price FROM "ProductAtShop" WHERE id=\'pas\'')).rows[0].price),9);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='COMPLETED' WHERE id=$1`,[j.id]);
  const review=await prepareReview(db,j.id);assert.equal(review.review.summary.eligible,1);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='SYNCING' WHERE id=$1`,[j.id]);
  assert.equal((await syncBatch(db,j.id)).count,1);await syncBatch(db,j.id);await syncBatch(db,j.id);
  const current=(await db.query('SELECT * FROM "SupplierCurrentPrice"')).rows[0];
  assert.equal(current.regularPrice,null);assert.equal(Number(current.effectivePrice),8.49);
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n,2);
  assert.equal((await db.query('SELECT "inHandStock" FROM "ProductAtShop" WHERE id=\'pas\'')).rows[0].inHandStock,17);
  assert.equal((await db.query('SELECT "productAtShopId" FROM "ListProduct"')).rows[0].productAtShopId,'pas');
  await assert.rejects(db.query('UPDATE "SupplierPriceHistory" SET currency=\'USD\''),/append-only/);
});
test('new observation at same price adds history; stale review rolls back with no new history',async()=>{
  const j=await job();await stageRecords(db,j,[source('8.49','2026-11-15T00:00:00Z')]);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='COMPLETED' WHERE id=$1`,[j.id]);
  await prepareReview(db,j.id);await db.query(`UPDATE "SupplierScrapeJob" SET status='SYNCING' WHERE id=$1`,[j.id]);
  await syncBatch(db,j.id);await syncBatch(db,j.id);
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n,3);
  const stale=await job();await stageRecords(db,stale,[source('7.49','2026-11-16T00:00:00Z')]);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='COMPLETED' WHERE id=$1`,[stale.id]);await prepareReview(db,stale.id);
  await db.query(`UPDATE "ProductAtShop" SET price=10,"offerPriceSource"=NULL WHERE id='pas'`);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='SYNCING' WHERE id=$1`,[stale.id]);
  await assert.rejects(syncBatch(db,stale.id),/reviewed price changed/);
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n,4);
  const manual=(await db.query('SELECT * FROM "SupplierCurrentPrice"')).rows[0];
  assert.equal(manual.manualOverride,true);assert.equal(Number(manual.effectivePrice),10);
  const observed=(await db.query('SELECT "priceObservedAt" FROM "ProductAtShop" WHERE id=\'pas\'')).rows[0].priceObservedAt;
  assert.ok(Date.now()-new Date(observed).getTime()<10000,'manual edits must advance the source timestamp');
  await db.query(`UPDATE "SupplierScrapeJob" SET status='FAILED' WHERE id=$1`,[stale.id]);
});
test('worker claims are exclusive and expired ownership recovers to resumable interrupted',async()=>{
  const j=await job();await db.query(`UPDATE "SupplierScrapeJob" SET status='QUEUED' WHERE id=$1`,[j.id]);
  const claims=await Promise.all([claimJob(db,'one'),claimJob(db,'two')]);assert.equal(claims.filter(Boolean).length,1);
  await db.query(`UPDATE "SupplierScrapeJob" SET "leaseUntil"=now()-interval '1 second' WHERE id=$1`,[j.id]);
  await recoverJobs(db);
  assert.equal((await db.query('SELECT status FROM "SupplierScrapeJob" WHERE id=$1',[j.id])).rows[0].status,'INTERRUPTED');
  await assert.rejects(stageRecords(db,claims.find(Boolean),[source('1','2026-11-17T00:00:00Z')]),/lease lost/);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='STOPPED' WHERE id=$1`,[j.id]);
});
test('real child process checkpoints before pause acknowledgment and resumes without restarting saved work',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'supplier-worker-'));process.env.SUPPLIER_SCRAPE_DATA_DIR=root;
  const fixture=path.join(root,'scraper.cjs');
  await fs.writeFile(fixture,`const fs=require('fs');const p=process.argv[2];let n=fs.existsSync(p)?Number(fs.readFileSync(p)):0;fs.writeFileSync(p,String(n+1));process.on('SIGINT',()=>{fs.writeFileSync(p+'.saved','yes');process.exit(130)});if(process.argv[3]==='resume'){fs.writeFileSync(p+'.complete','yes');process.exit(0)}setInterval(()=>{},1000);`);
  const adapter={preflight:async()=>({available:true}),buildCommand:async(_s,{jobDir,resume})=>({command:process.execPath,args:[fixture,path.join(jobDir,'count'),resume?'resume':'new'],cwd:root}),
    readProgress:async(_s,{jobDir})=>({status:await fs.access(path.join(jobDir,'count.complete')).then(()=>true,()=>false)?'completed':'running',progress:{success:1}}),loadRecords:async()=>[source('8.49','2026-11-18T00:00:00Z')]};
  const j=await job();await db.query(`UPDATE "SupplierScrapeJob" SET status='QUEUED',generation=0 WHERE id=$1`,[j.id]);
  const claimed=await claimJob(db,'real-worker');const work=runScrape(db,claimed,{adapter});
  const counter=path.join(root,j.id,'count');
  for(let i=0;i<100&&!await fs.access(counter).then(()=>true,()=>false);i++)await new Promise(r=>setTimeout(r,30));
  let staged=0;
  for(let i=0;i<100&&!staged;i++){
    staged=(await db.query('SELECT count(*)::int n FROM "SupplierScrapeRecord" WHERE "jobId"=$1',[j.id])).rows[0].n;
    if(!staged)await new Promise(r=>setTimeout(r,50));
  }
  assert.equal(staged,1,'saved observations must become reviewable before the child exits');
  assert.equal((await db.query('SELECT status FROM "SupplierScrapeJob" WHERE id=$1',[j.id])).rows[0].status,'RUNNING');
  await db.query(`UPDATE "SupplierScrapeJob" SET progress=progress || '{"synced":7}'::jsonb WHERE id=$1`,[j.id]);
  await new Promise(r=>setTimeout(r,1700));
  assert.equal((await db.query('SELECT progress FROM "SupplierScrapeJob" WHERE id=$1',[j.id])).rows[0].progress.synced,7);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='PAUSE_REQUESTED' WHERE id=$1`,[j.id]);await work;
  assert.equal((await db.query('SELECT status FROM "SupplierScrapeJob" WHERE id=$1',[j.id])).rows[0].status,'PAUSED');
  assert.equal((await db.query('SELECT progress FROM "SupplierScrapeJob" WHERE id=$1',[j.id])).rows[0].progress.synced,7);
  assert.equal(await fs.readFile(counter+'.saved','utf8'),'yes');
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierScrapeRecord" WHERE "jobId"=$1',[j.id])).rows[0].n,1);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='QUEUED' WHERE id=$1`,[j.id]);
  await runScrape(db,await claimJob(db,'real-worker'),{adapter});
  assert.equal(await fs.readFile(counter,'utf8'),'2');
  assert.equal((await db.query('SELECT status FROM "SupplierScrapeJob" WHERE id=$1',[j.id])).rows[0].status,'COMPLETED');
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierScrapeRecord" WHERE "jobId"=$1',[j.id])).rows[0].n,1);
});
test('verified promotion expiry reverts current and comparison projection once while retaining promotion history',async()=>{
  const current=(await db.query('SELECT * FROM "SupplierCurrentPrice" LIMIT 1')).rows[0];
  const deadline=new Date(Date.now()-1000).toISOString();
  await transaction(db,async tx=>{
    await tx.query("SET LOCAL paymi.supplier_sync='on'");
    const projection={currentPriceId:current.id,regularPrice:'12.00',promotionPrice:'5.00',effectivePrice:'5.00',validUntil:deadline};
    await tx.query(`UPDATE "ProductAtShop" SET price=12,"offerPrice"=5,"offerPriceSource"='SUPPLIER_SYNC_CURRENT',"sourcePricing"=$1 WHERE id='pas'`,[{current:projection}]);
    await tx.query(`UPDATE "SupplierCurrentPrice" SET "regularPrice"=12,"promotionPrice"=5,"effectivePrice"=5,"validUntil"=$1,"manualOverride"=false WHERE id=$2`,[deadline,current.id]);
  });
  assert.equal(await expirePrices(db),1);assert.equal(await expirePrices(db),0);
  const price=(await db.query('SELECT * FROM "ProductAtShop" WHERE id=\'pas\'')).rows[0];
  assert.equal(Number(price.offerPrice),12);assert.equal(price.sourcePricing.current.promotionPrice,null);
  assert.equal((await db.query(`SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "recordKind"='PROMOTION_EXPIRY'`)).rows[0].n,1);
});
test('HTTP routes enforce admin access and exact review token before synchronization',async()=>{
  await db.query(`UPDATE "ProductAtShop" SET "offerPrice"=NULL WHERE id='pas'`);
  // The manual edit above advances priceObservedAt. Review a new observation
  // instead of depending on an earlier fixed-date fixture remaining current.
  const j=await job();await stageRecords(db,j,[source('8.49',new Date().toISOString())]);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='COMPLETED' WHERE id=$1`,[j.id]);
  const app=express();app.use(express.json());
  app.use((req,_res,next)=>{if(req.headers['x-test-role'])req.user={id:1,userType:req.headers['x-test-role']};next();});
  app.use('/scraping',supplierRoutes);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const endpoint=`http://127.0.0.1:${server.address().port}/scraping`;
  try{
    assert.equal((await fetch(endpoint+'/jobs?supplier=BESTWAY')).status,401);
    assert.equal((await fetch(endpoint+'/jobs?supplier=BESTWAY',{headers:{'x-test-role':'CUSTOMER'}})).status,403);
    const review=await fetch(`${endpoint}/jobs/${j.id}/review`,{headers:{'x-test-role':'ADMIN'}});assert.equal(review.status,200);
    const payload=await review.json();assert.ok(payload.reviewToken);
    assert.equal(payload.rows[0].expectedFingerprint,undefined);
    const post=token=>fetch(`${endpoint}/jobs/${j.id}/sync`,{method:'POST',headers:{'x-test-role':'ADMIN','content-type':'application/json'},body:JSON.stringify({reviewToken:token})});
    assert.equal((await post('wrong')).status,409);assert.equal((await post(payload.reviewToken)).status,202);
    assert.equal((await post(payload.reviewToken)).status,202);
  }finally{await new Promise(resolve=>server.close(resolve));const {database}=await import('../src/services/supplierScraping/store.js');await database().end();}
});
test('stopping an interrupted worker stages the retained checkpoint before exposing review',async()=>{
  await db.query(`UPDATE "SupplierScrapeJob" SET status='FAILED' WHERE status='SYNCING'`);
  const j=await job(),dir=path.join(process.env.SUPPLIER_SCRAPE_DATA_DIR,j.id);await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'products.checkpoint.json'),JSON.stringify({products:[source().source],pricing_context:{depot:'810'},status:'interrupted'}));
  await db.query(`UPDATE "SupplierScrapeJob" SET status='STOP_REQUESTED',"leaseOwner"=NULL WHERE id=$1`,[j.id]);
  await finalizeStoppedJobs(db);
  assert.equal((await db.query('SELECT status FROM "SupplierScrapeJob" WHERE id=$1',[j.id])).rows[0].status,'STOPPED');
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierScrapeRecord" WHERE "jobId"=$1',[j.id])).rows[0].n,1);
});

async function httpFixture(t){
  const app=express();app.use(express.json());app.use((req,_res,next)=>{req.user={id:1,userType:'ADMIN'};next();});
  app.use('/scraping',createSupplierScrapingRouter({getDatabase:()=>db}));
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  return async(route,body)=>{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/scraping${route}`,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  };
}
test('live snapshots exclude later rows, keep scraper running, and merge new quantity prices on the next approval',async t=>{
  const request=await httpFixture(t),j=await job();
  await db.query(`INSERT INTO "ProductPackaging"(id,"productId","unitsPerCase","packageSizeKey") VALUES('pack12','p',12,'120g')`);
  const observed=new Date(Date.now()+1000).toISOString();
  await stageRecords(db,j,[source('8.00',observed)]);
  const first=await request(`/jobs/${j.id}/review`);assert.equal(first.status,200);assert.equal(first.body.summary.eligible,1);
  const token=first.body.reviewToken;assert.ok(token);
  const extra=source('60.00',observed);Object.assign(extra,{units:12,packDisplay:'120g × 12',sourceKey:'case12'});
  await stageRecords(db,j,[extra]);
  const frozen=await request(`/jobs/${j.id}/review`);assert.equal(frozen.body.rows.length,1);assert.equal(frozen.body.pendingCount,1);assert.equal(frozen.body.reviewToken,token);
  const approve=await request(`/jobs/${j.id}/sync`,{reviewToken:token});assert.equal(approve.status,202);assert.equal(approve.body.job.status,'RUNNING');assert.equal(approve.body.job.syncStatus,'RUNNING');
  assert.equal((await request(`/jobs/${j.id}/review/refresh`,{})).status,409);
  assert.equal((await request(`/jobs/${j.id}/sync`,{reviewToken:token})).status,202);
  const blocker=await db.connect();await blocker.query('BEGIN');await blocker.query('SELECT id FROM "ProductAtShop" WHERE id=\'pas\' FOR UPDATE');
  const merging=syncBatch(db,j.id);
  try{
    for(let i=0;i<50;i++){
      const waiting=(await db.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%ProductAtShop%FOR UPDATE%'`)).rows[0].n;
      if(waiting)break;await new Promise(r=>setTimeout(r,20));
    }
    await transaction(db,async tx=>{await tx.query("SET LOCAL statement_timeout='500ms'");await tx.query('UPDATE "SupplierScrapeJob" SET "leaseUntil"=now()+interval \'45 seconds\' WHERE id=$1',[j.id]);});
    await stageRecords(db,j,[extra,source('8.00',observed)]); // replay also remains nonblocking
  }finally{await blocker.query('ROLLBACK');blocker.release();}
  assert.equal((await merging).count,1);assert.equal((await syncBatch(db,j.id)).done,true);
  let live=(await request(`/jobs/${j.id}`)).body.job;assert.equal(live.status,'RUNNING');assert.equal(live.syncStatus,'COMPLETED');assert.equal(live.progress.synced,1);assert.equal(live.unreviewedCount,1);
  const historyBefore=(await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "jobId"=$1',[j.id])).rows[0].n;
  await request(`/jobs/${j.id}/sync`,{reviewToken:token});await syncBatch(db,j.id);
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "jobId"=$1',[j.id])).rows[0].n,historyBefore);
  assert.equal((await request(`/jobs/${j.id}/review/refresh`,{})).status,200);
  const second=(await request(`/jobs/${j.id}/review`)).body;assert.equal(second.summary.newTiers,1);assert.notEqual(second.reviewToken,token);
  assert.equal((await request(`/jobs/${j.id}/sync`,{reviewToken:token})).status,409);
  await request(`/jobs/${j.id}/sync`,{reviewToken:second.reviewToken});await syncBatch(db,j.id);await syncBatch(db,j.id);
  const base=(await db.query('SELECT * FROM "ProductAtShop" WHERE id=\'pas\'')).rows[0];assert.equal(Number(base.price),8);assert.equal(base.unitsPerPack,1);assert.equal(base.inHandStock,17);
  const tier=(await db.query('SELECT * FROM "PriceTier" WHERE "productAtShopId"=\'pas\'')).rows[0];assert.equal(Number(tier.price),60);assert.equal(tier.quantity,12);assert.equal(tier.packagingId,'pack12');assert.equal(tier.sourcePricing.quantityBasis,'RETAIL_UNITS');
  live=(await request(`/jobs/${j.id}`)).body.job;assert.equal(live.status,'RUNNING');assert.equal(live.progress.synced,2);
  assert.equal((await db.query(`SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "jobId"=$1 AND "recordKind"='LEGACY_BASELINE'`,[j.id])).rows[0].n,0);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='STOPPED' WHERE id=$1`,[j.id]);
});
test('ActiveHub creates only the reviewed supplier link to a verified existing product, with no fabricated baseline',async t=>{
  const request=await httpFixture(t),id=randomUUID();
  const j=(await db.query(`INSERT INTO "SupplierScrapeJob"(id,supplier,"shopId",status,"leaseOwner",generation) VALUES($1,'COSTCUTTER',$2,'RUNNING','test',1) RETURNING *`,[id,suppliers.COSTCUTTER.id])).rows[0];
  const record=source('40.00',new Date().toISOString());Object.assign(record,{supplier:'COSTCUTTER',units:12,packDisplay:'12x120g',sourceKey:'activehub-case12',evidence:{pricingContext:{accountScope:'test',storeScope:'test-store'}}});
  await stageRecords(db,j,[record]);const review=(await request(`/jobs/${id}/review`)).body;
  assert.equal(review.summary.newAssociations,1);assert.equal(review.rows[0].operation,'CREATE_ASSOCIATION');assert.equal(review.rows[0].regularPrice,null);
  await request(`/jobs/${id}/sync`,{reviewToken:review.reviewToken});await syncBatch(db,id);await syncBatch(db,id);
  const linked=(await db.query('SELECT * FROM "ProductAtShop" WHERE "shopId"=$1',[suppliers.COSTCUTTER.id])).rows;
  assert.equal(linked.length,1);assert.equal(linked[0].productId,'p');assert.equal(linked[0].packagingId,'pack12');assert.equal(linked[0].unitsPerPack,12);assert.equal(Number(linked[0].price),40);
  assert.equal((await db.query('SELECT count(*)::int n FROM "Product"')).rows[0].n,1);
  assert.equal((await db.query(`SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "jobId"=$1 AND "recordKind"='LEGACY_BASELINE'`,[id])).rows[0].n,0);
  assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "jobId"=$1',[id])).rows[0].n,1);
  await db.query(`UPDATE "SupplierScrapeJob" SET status='STOPPED' WHERE id=$1`,[id]);
});

const validCode=base=>{const digits=base.split('').map(Number);const sum=digits.reduce((n,d,i)=>n+d*((digits.length-i)%2?3:1),0);return base+((10-sum%10)%10);};
const activeSource=(code,units=7,extra={})=>({...source('10.79',new Date().toISOString()),supplier:'COSTCUTTER',sourceProductId:'998877',productName:'New retail four pack',barcode:code,code:code.padStart(14,'0'),units,unitSize:'4s',packDisplay:`${units} x 4s`,sourceKey:`new:${code}:${units}`,evidence:{pricingContext:{accountScope:'test',storeScope:'test-store'}},...extra});
async function activeJob(){return (await db.query(`INSERT INTO "SupplierScrapeJob"(id,supplier,"shopId",status,"leaseOwner",generation) VALUES($1,'COSTCUTTER',$2,'RUNNING','test',1) RETURNING *`,[randomUUID(),suppliers.COSTCUTTER.id])).rows[0];}
test('ActiveHub imports new master products and multiple nested case quantities atomically',async t=>{
 const request=await httpFixture(t),j=await activeJob(),code=validCode('501234567890');
 await stageRecords(db,j,[activeSource(code,12),activeSource(code,7)]);
 let review=(await request(`/jobs/${j.id}/review`)).body;assert.equal(review.summary.newProducts,1);assert.equal(review.summary.newPackaging,2);assert.equal(review.summary.newTiers,1);
 await request(`/jobs/${j.id}/sync`,{reviewToken:review.reviewToken});assert.equal((await syncBatch(db,j.id)).count,2);await syncBatch(db,j.id);
 const p=(await db.query('SELECT * FROM "Product" WHERE barcode=$1',[code])).rows[0];assert.equal(p.packetSize,'4s');assert.equal(p.caseBarcode,null);
 const packs=(await db.query('SELECT * FROM "ProductPackaging" WHERE "productId"=$1 ORDER BY "unitsPerCase"',[p.id])).rows;assert.deepEqual(packs.map(x=>x.unitsPerCase),[7,12]);assert.ok(packs.every(x=>x.caseBarcode===null&&x.packageSizeKey==='4s'));
 const parent=(await db.query('SELECT * FROM "ProductAtShop" WHERE "productId"=$1',[p.id])).rows[0];assert.equal(parent.unitsPerPack,7);assert.equal(parent.offerPriceSource,'SUPPLIER_SYNC_CURRENT');
 const tier=(await db.query('SELECT * FROM "PriceTier" WHERE "productAtShopId"=$1',[parent.id])).rows[0];assert.equal(tier.quantity,12);assert.equal(tier.sourcePricing.quantityBasis,'RETAIL_UNITS');
 assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "jobId"=$1',[j.id])).rows[0].n,2);
 await db.query(`UPDATE "SupplierScrapeJob" SET status='STOPPED' WHERE id=$1`,[j.id]);
});
test('row corrections preserve source, reject stale edits, and synchronize only the selected observation',async t=>{
 const request=await httpFixture(t),j=await activeJob(),code=validCode('509876543210'),outer=validCode('1509876543210');
 const bad=activeSource(code,7,{barcode:'bad',code:null,sourceKey:'edit-me',inputProblems:['missing_or_invalid_gtin']});
 await stageRecords(db,j,[bad,activeSource(validCode('508765432109'),12)]);
 const initial=(await request(`/jobs/${j.id}/review`)).body;const row=initial.rows.find(r=>r.barcode==='bad');assert.equal(row.status,'BLOCKED');
 const before=(await request(`/jobs/${j.id}/records/${row.id}`)).body.record;assert.equal(before.original.barcode,'bad');assert.equal(before.editable,true);
 const fields={...before.fields,barcode:code,caseBarcode:outer};
 assert.equal((await request(`/jobs/${j.id}/records/${row.id}/edit`,{version:99,fields})).status,409);
 const edited=await request(`/jobs/${j.id}/records/${row.id}/edit`,{version:0,fields});assert.equal(edited.status,200);assert.equal(edited.body.record.version,1);assert.equal(edited.body.record.review.status,'ELIGIBLE');assert.equal(edited.body.record.original.barcode,'bad');
 const queued=await request(`/jobs/${j.id}/records/${row.id}/sync`,{version:1});assert.equal(queued.status,202);assert.equal((await syncBatch(db,j.id)).count,1);await syncBatch(db,j.id);
 assert.equal((await db.query('SELECT count(*)::int n FROM "SupplierPriceHistory" WHERE "jobId"=$1',[j.id])).rows[0].n,1);
 const p=(await db.query('SELECT * FROM "Product" WHERE barcode=$1',[code])).rows[0];assert.equal(p.caseBarcode,outer);
 const pack=(await db.query('SELECT * FROM "ProductPackaging" WHERE "productId"=$1',[p.id])).rows[0];assert.equal(pack.caseBarcode,outer);assert.equal(pack.caseGtin,outer.padStart(14,'0'));assert.equal(pack.unitsPerCase,7);
 const saved=(await db.query('SELECT normalized,"correctionLog","editVersion" FROM "SupplierScrapeRecord" WHERE id=$1',[row.id])).rows[0];assert.equal(saved.normalized.barcode,'bad');assert.equal(saved.correctionLog.length,1);
 assert.equal((await request(`/jobs/${j.id}/records/${row.id}/edit`,{version:1,fields})).status,409);
 const remaining=(await request(`/jobs/${j.id}/review`)).body;assert.equal(remaining.summary.eligible,1);assert.ok(remaining.reviewToken);assert.equal((await request(`/jobs/${j.id}/sync`,{reviewToken:remaining.reviewToken})).status,202);assert.equal((await syncBatch(db,j.id)).count,1);await syncBatch(db,j.id);
 await db.query(`UPDATE "SupplierScrapeJob" SET status='STOPPED' WHERE id=$1`,[j.id]);
});
