import {randomUUID} from 'node:crypto';
import {failure,reviewRecords,publicJob} from './core.js';
import {getJob,loadState,transaction,log} from './store.js';
import {effectiveRecord,recordFields,validateCorrection} from './corrections.js';
export const publicReview=r=>r&&Object.fromEntries(['id','title','barcode','caseBarcode','packLabel','unitsPerPack','pricedUnitSize','regularPrice','promotionPrice','effectivePrice','previousPrice','change','status','reasons','promotionText','operation','createProduct','createPackaging'].map(k=>[k,r[k]??null]));
async function storedRecord(db,jobId,id,lock=false){const row=(await db.query(`SELECT id,"sourceKey",normalized-'source' AS normalized,review,corrections,"editVersion","correctionLog" FROM "SupplierScrapeRecord" WHERE "jobId"=$1 AND id=$2${lock?' FOR UPDATE':''}`,[jobId,id])).rows[0];if(!row)throw failure('Supplier observation not found.',404);return row;}
async function detail(db,job,row){
 const normalized=effectiveRecord(row),state=await loadState(db,job.supplier,[normalized]);
 const review=row.review?.status==='SYNCED'?row.review:reviewRecords(job.supplier,[normalized],state)[0];
 return {id:row.id,status:review.status,editable:row.review?.status!=='SYNCED'&&job.syncStatus!=='RUNNING',version:row.editVersion,
  fields:{...recordFields(normalized),caseBarcode:normalized.caseBarcode??review.caseBarcode??null},original:recordFields(row.normalized),review:publicReview(review),
  matching:state.products.map(p=>({productId:p.id,title:p.title,barcode:p.barcode,packetSize:p.packetSize,caseBarcode:p.caseBarcode,packaging:state.packaging.filter(pack=>pack.productId===p.id).map(pack=>({id:pack.id,unitsPerCase:pack.unitsPerCase,packageSize:pack.packageSize??pack.packageSizeKey,caseBarcode:pack.caseBarcode}))}))};
}
export async function recordDetail(db,jobId,id){return detail(db,await getJob(db,jobId),await storedRecord(db,jobId,id));}
async function lockEdit(tx,jobId){const locked=(await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) locked',[`supplier-review:${jobId}`])).rows[0].locked;if(!locked)throw failure('Matching is being refreshed. Try again when it finishes.');return getJob(tx,jobId,true);}
async function snapshot(tx,job,row,review){
 const token=randomUUID();
 await tx.query(`UPDATE "SupplierScrapeRecord" SET review=jsonb_set(review,'{reviewToken}',to_jsonb($2::text)) WHERE "jobId"=$1 AND review IS NOT NULL AND review->>'status'!='SYNCED'`,[job.id,token]);
 await tx.query('UPDATE "SupplierScrapeRecord" SET review=$2 WHERE id=$1',[row.id,{...review,reviewToken:token}]);
 const summary=(await tx.query(`SELECT count(*) FILTER(WHERE review IS NOT NULL)::int total,count(*) FILTER(WHERE review->>'status'='ELIGIBLE')::int eligible,count(*) FILTER(WHERE review->>'status'='BLOCKED')::int blocked,count(*) FILTER(WHERE review->>'status'='SYNCED')::int synced,count(*) FILTER(WHERE review->>'status'='ELIGIBLE' AND review->>'change'!='Unchanged')::int changed,count(*) FILTER(WHERE review->>'status'='ELIGIBLE' AND review->>'change'='Unchanged')::int unchanged,count(*) FILTER(WHERE review->>'status'='ELIGIBLE' AND review->>'createAssociation'='true')::int "newAssociations",count(*) FILTER(WHERE review->>'status'='ELIGIBLE' AND review->>'createTier'='true')::int "newTiers",count(DISTINCT review->>'productId') FILTER(WHERE review->>'status'='ELIGIBLE' AND review->>'createProduct'='true')::int "newProducts",count(DISTINCT review->>'packagingId') FILTER(WHERE review->>'status'='ELIGIBLE' AND review->>'createPackaging'='true')::int "newPackaging" FROM "SupplierScrapeRecord" WHERE "jobId"=$1`,[job.id])).rows[0];
 return (await tx.query(`UPDATE "SupplierScrapeJob" SET "reviewToken"=$2,review=$3,"syncStatus"='IDLE',"syncError"=NULL,"syncRecordIds"=NULL,"updatedAt"=now() WHERE id=$1 RETURNING *`,[job.id,token,{summary,preparedAt:new Date().toISOString(),mappingVersion:'supplier-scraping-v3'}])).rows[0];
}
export async function editRecord(db,jobId,id,body,actor){
 await transaction(db,async tx=>{
  const job=await lockEdit(tx,jobId);if(job.syncStatus==='RUNNING'||job.status==='SYNCING')throw failure('Wait for synchronization to finish before correcting a row.');
  const row=await storedRecord(tx,jobId,id,true);if(row.review?.status==='SYNCED')throw failure('This observation is already synchronized; its history is retained.');
  if(!Number.isInteger(body.version)||body.version!==row.editVersion)throw failure('This row changed. Reopen its details before saving.');
  const fields={...validateCorrection(body.fields,job.supplier),_correctedAt:new Date().toISOString()},event={at:fields._correctedAt,actor:actor??null,version:row.editVersion+1,before:row.corrections,after:fields};
  row.corrections=fields;row.editVersion++;
  const normalized=effectiveRecord(row),review=reviewRecords(job.supplier,[normalized],await loadState(tx,job.supplier,[normalized]))[0];
  await tx.query(`UPDATE "SupplierScrapeRecord" SET corrections=$2,"editVersion"=$3,"correctionLog"="correctionLog" || $4::jsonb WHERE id=$1`,[id,fields,row.editVersion,JSON.stringify([event])]);
  await snapshot(tx,job,row,review);await log(tx,jobId,'An administrator corrected a supplier observation; the original source is retained.');
 });
 return {record:await recordDetail(db,jobId,id),job:publicJob(await getJob(db,jobId))};
}
export async function synchronizeRecord(db,jobId,id,body){
 const job=await transaction(db,async tx=>{
  let job=await lockEdit(tx,jobId);const row=await storedRecord(tx,jobId,id,true);
  if(!Number.isInteger(body.version)||body.version!==row.editVersion)throw failure('This row changed. Reopen its details before synchronizing.');
  if(row.review?.status==='SYNCED')return job;
  if(job.syncStatus==='RUNNING'){if(Array.isArray(job.syncRecordIds)&&job.syncRecordIds.length===1&&job.syncRecordIds[0]===id)return job;throw failure('Another synchronization is running. Wait for it to finish.');}
  const normalized=effectiveRecord(row),review=reviewRecords(job.supplier,[normalized],await loadState(tx,job.supplier,[normalized]))[0];
  if(review.status!=='ELIGIBLE')throw failure(`Correct this observation before synchronizing: ${review.reasons.map(r=>r.replaceAll('_',' ')).join(', ')}.`);
  job=await snapshot(tx,job,row,review);
  job=(await tx.query(`UPDATE "SupplierScrapeJob" SET "syncStatus"='RUNNING',"approvedReviewToken"="reviewToken","syncRecordIds"=$2,"updatedAt"=now() WHERE id=$1 RETURNING *`,[jobId,JSON.stringify([id])])).rows[0];
  await log(tx,jobId,'Administrator requested synchronization of one product observation.');return job;
 });
 return {job:publicJob(job),record:await recordDetail(db,jobId,id)};
}
