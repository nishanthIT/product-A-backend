import {randomUUID} from 'node:crypto';
import {barcodeAliases} from '../productBarcodes.js';
import {getEffectivePrice} from '../supplierPricing.js';
import {digest,failure,pricingFingerprint,parentConfigurationFingerprint,reviewRecords} from './core.js';
import {loadState} from './store.js';
import {effectiveRecord} from './corrections.js';

// Validate one locked snapshot, then write bounded sets. No per-product network
// round trips: a large catalogue must not hold transactions open for hours.
export async function applyReviewedBatch(tx,job,rows){
  const records=rows.map(effectiveRecord),aliases=[...new Set(records.flatMap(r=>[...barcodeAliases(r.barcode),...barcodeAliases(r.caseBarcode)]))].sort();
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended(code,0)) FROM unnest($1::text[]) code ORDER BY code',[aliases.map(code=>`supplier-barcode:${code}`)]);
  let state=await loadState(tx,job.supplier,records);
  await tx.query('SELECT id FROM "Product" WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[state.products.map(p=>p.id)]);
  await tx.query('SELECT id FROM "ProductAtShop" WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[state.prices.map(p=>p.id)]);
  await tx.query('SELECT id FROM "ProductPackaging" WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[state.packaging.map(p=>p.id)]);
  await tx.query('SELECT id FROM "PriceTier" WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[state.tiers.map(p=>p.id)]);
  state=await loadState(tx,job.supplier,records);
  const freshRows=reviewRecords(job.supplier,records,state),freshById=new Map(freshRows.map(r=>[r.id,r]));
  const productCreates=new Map(),packCreates=new Map(),productUpdates=new Map(),caseUpdates=new Map();
  const parents=new Map(),tiers=new Map(),promotions=new Map(),currents=[],history=[];
  const prior=(await tx.query('SELECT * FROM "SupplierCurrentPrice" WHERE "productAtShopId"=ANY($1::text[]) ORDER BY id FOR UPDATE',[[...new Set(rows.map(row=>row.review.productAtShopId))]])).rows;
  const approvedBases=new Set(rows.filter(row=>row.review.createAssociation).map(row=>row.review.productAtShopId));
  for(const row of rows){
    const r=row.review,fresh=freshById.get(row.id),record=records.find(r=>r.id===row.id);
    const parent=state.prices.find(p=>p.id===r.productAtShopId),target=r.priceTierId?state.tiers.find(t=>t.id===r.priceTierId):parent;
    if(r.createAssociation?Boolean(parent):!parent&&!approvedBases.has(r.productAtShopId))throw failure(`Supplier relationship changed for ${r.title}. Refresh matching.`);
    if(r.expectedParentFingerprint&&parentConfigurationFingerprint(parent)!==r.expectedParentFingerprint)throw failure('A reviewed pack configuration changed. Refresh matching.');
    if(r.createTier||r.createAssociation?Boolean(target):!target||pricingFingerprint(target)!==r.expectedFingerprint)throw failure('A reviewed price changed. Refresh the review before synchronizing the remaining rows.');
    if(!fresh||fresh.status!=='ELIGIBLE'||fresh.productId!==r.productId||fresh.productAtShopId!==r.productAtShopId||fresh.priceTierId!==r.priceTierId||fresh.packagingId!==r.packagingId||fresh.unitsPerPack!==r.unitsPerPack)
      throw failure(`Product matching changed for ${r.title}. Open the product details or refresh matching.`);
    if(fresh.productCreate)productCreates.set(fresh.productId,fresh.productCreate);
    if(fresh.packagingCreate)packCreates.set(fresh.packagingId,fresh.packagingCreate);
    if(fresh.productUpdate)productUpdates.set(fresh.productId,fresh.productUpdate);
    if(fresh.caseBarcodeUpdate)caseUpdates.set(fresh.packagingId,fresh.caseBarcodeUpdate);
    // The approved plan cannot grow to include new master mutations unnoticed.
    for(const key of ['productCreate','packagingCreate','caseBarcodeUpdate','productUpdate'])if(fresh[key]&&!r[key])throw failure('The product configuration changed. Refresh matching.');
    if(r.createAssociation)parents.set(r.productAtShopId,{id:r.productAtShopId,shopId:job.shopId,productId:r.productId,price:r.regularPrice??r.effectivePrice,packagingId:r.packagingId,unitsPerPack:r.unitsPerPack,pricedUnitSize:r.pricedUnitSize,priceObservedAt:r.observedAt});
    if(r.createTier)tiers.set(r.priceTierId,{id:r.priceTierId,productAtShopId:r.productAtShopId,quantity:r.unitsPerPack,price:r.effectivePrice,packagingId:r.packagingId,priceObservedAt:r.observedAt});
    let promoId=null;
    if(r.metadata.promotion===true||r.promotionText){const sourceIdentity=String(r.metadata.promotionId||r.metadata.promotionName||record.sourceProductId);promoId=digest([job.shopId,sourceIdentity,r.metadata,r.pricingContextKey]);promotions.set(promoId,{id:promoId,shopId:job.shopId,sourceIdentity,versionHash:digest(r.metadata),contextKey:r.pricingContextKey,kind:r.promotionPrice?'single_price':'unknown',metadata:r.metadata});}
    const currentId=digest([r.productAtShopId,r.configurationKey,r.pricingContextKey]);
    const previous=prior.filter(p=>p.productAtShopId===r.productAtShopId&&p.configurationKey===r.configurationKey);
    if(previous.some(p=>p.pricingContextKey!==r.pricingContextKey))throw failure('Supplier account/depot context differs from the published price.');
    r.metadata={...r.metadata,sourceReference:{jobId:job.id,recordId:row.id},mappingVersion:r.mappingVersion};
    currents.push({id:currentId,shopId:job.shopId,productId:r.productId,productAtShopId:r.productAtShopId,priceTierId:r.priceTierId,configurationKey:r.configurationKey,pricingContextKey:r.pricingContextKey,regularPrice:r.regularPrice,promotionPrice:r.promotionPrice,supplierCurrentPrice:r.supplierCurrentPrice,effectivePrice:r.effectivePrice,promotionId:promoId,sourcePricing:r.metadata,observedAt:r.observedAt,jobId:job.id});
    if(!previous.length&&!r.createAssociation&&!r.createTier){
      const old=r.priceTierId?{price:Number(target.price),originalPrice:job.supplier==='DHAMECHA'?Number(target.price):null,hasActiveOffer:false}:getEffectivePrice(target);
      if(old.price>0)history.push({id:randomUUID(),currentPriceId:currentId,jobId:job.id,sourceKey:`baseline:${currentId}`,regularPrice:job.supplier==='DHAMECHA'?old.originalPrice:null,promotionPrice:old.hasActiveOffer?old.offerPrice:null,supplierCurrentPrice:old.price,effectivePrice:old.price,promotionId:null,observedAt:target.priceObservedAt||target.updatedAt||new Date(),recordKind:'LEGACY_BASELINE',sourceReference:{timestampKnown:Boolean(target.priceObservedAt||target.updatedAt),previousPricing:target}});
    }
    history.push({id:randomUUID(),currentPriceId:currentId,jobId:job.id,sourceKey:row.sourceKey,regularPrice:r.regularPrice,promotionPrice:r.promotionPrice,supplierCurrentPrice:r.supplierCurrentPrice,effectivePrice:r.effectivePrice,promotionId:promoId,observedAt:r.observedAt,recordKind:'SCRAPE',sourceReference:{recordId:row.id,mappingVersion:r.mappingVersion,correctionVersion:row.editVersion||0}});

  }
  const query=async(sql,values)=>{if(values.length)await tx.query(sql,[JSON.stringify(values)]);};
  await query(`INSERT INTO "Product"(id,title,barcode,"packetSize","caseBarcode",rrp) SELECT id,title,barcode,"packetSize",NULL,NULL FROM jsonb_to_recordset($1::jsonb) AS x(id text,title text,barcode text,"packetSize" text)`,[...productCreates.values()]);
  await query(`UPDATE "Product" p SET "packetSize"=x."packetSize" FROM jsonb_to_recordset($1::jsonb) AS x(id text,"packetSize" text) WHERE p.id=x.id AND (p."packetSize" IS NULL OR p."packetSize"='')`,[...productUpdates.values()]);
  await query(`INSERT INTO "ProductPackaging"(id,"productId","caseBarcode","caseGtin","unitsPerCase","packageSize","packageSizeKey",packing,source,"sourceReferences") SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id text,"productId" text,"caseBarcode" text,"caseGtin" text,"unitsPerCase" int,"packageSize" text,"packageSizeKey" text,packing text,source text,"sourceReferences" jsonb)`,[...packCreates.values()]);
  await query(`UPDATE "ProductPackaging" p SET "caseBarcode"=x."caseBarcode","caseGtin"=x."caseGtin" FROM jsonb_to_recordset($1::jsonb) AS x(id text,"caseBarcode" text,"caseGtin" text) WHERE p.id=x.id`,[...caseUpdates.values()]);
  // Legacy single-case field is only a compatibility view when there is one
  // unambiguous case. Every case barcode always lives on its exact packaging.
  const touched=[...new Set(rows.map(row=>row.review.productId))];
  if(packCreates.size||caseUpdates.size)await tx.query(`UPDATE "Product" p SET "caseBarcode"=q.barcode FROM (SELECT "productId",min("caseBarcode") barcode FROM "ProductPackaging" WHERE "productId"=ANY($1::text[]) GROUP BY "productId" HAVING count(*)=1 AND count("caseBarcode")=1) q WHERE p.id=q."productId" AND (p."caseBarcode" IS NULL OR p."caseBarcode"='')`,[touched]);
  await query(`INSERT INTO "ProductAtShop"(id,"shopId","productId",price,"packagingId","unitsPerPack","pricedUnitSize","priceObservedAt") SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id text,"shopId" text,"productId" text,price numeric,"packagingId" text,"unitsPerPack" int,"pricedUnitSize" text,"priceObservedAt" timestamp)`,[...parents.values()]);
  await query(`INSERT INTO "PriceTier"(id,"productAtShopId",quantity,price,"packagingId","priceObservedAt") SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id text,"productAtShopId" text,quantity int,price numeric,"packagingId" text,"priceObservedAt" timestamp)`,[...tiers.values()]);
  await query(`INSERT INTO "SupplierPromotion"(id,"shopId","sourceIdentity","versionHash","contextKey",kind,metadata) SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id text,"shopId" text,"sourceIdentity" text,"versionHash" text,"contextKey" text,kind text,metadata jsonb) ON CONFLICT DO NOTHING`,[...promotions.values()]);
  await query(`INSERT INTO "SupplierCurrentPrice"(id,"shopId","productId","productAtShopId","priceTierId","configurationKey","pricingContextKey","regularPrice","promotionPrice","supplierCurrentPrice","effectivePrice","promotionId","sourcePricing","observedAt","jobId") SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id text,"shopId" text,"productId" text,"productAtShopId" text,"priceTierId" text,"configurationKey" text,"pricingContextKey" text,"regularPrice" numeric,"promotionPrice" numeric,"supplierCurrentPrice" numeric,"effectivePrice" numeric,"promotionId" text,"sourcePricing" jsonb,"observedAt" timestamp,"jobId" text) ON CONFLICT ("productAtShopId","configurationKey","pricingContextKey") DO UPDATE SET "regularPrice"=EXCLUDED."regularPrice","promotionPrice"=EXCLUDED."promotionPrice","supplierCurrentPrice"=EXCLUDED."supplierCurrentPrice","effectivePrice"=EXCLUDED."effectivePrice","promotionId"=EXCLUDED."promotionId","sourcePricing"=EXCLUDED."sourcePricing","observedAt"=EXCLUDED."observedAt","jobId"=EXCLUDED."jobId","updatedAt"=now(),revision="SupplierCurrentPrice".revision+1,"manualOverride"=false`,currents);
  await query(`INSERT INTO "SupplierPriceHistory"(id,"currentPriceId","jobId","sourceKey","regularPrice","promotionPrice","supplierCurrentPrice","effectivePrice",currency,"promotionId","observedAt","recordKind","sourceReference") SELECT id,"currentPriceId","jobId","sourceKey","regularPrice","promotionPrice","supplierCurrentPrice","effectivePrice",'GBP',"promotionId","observedAt","recordKind","sourceReference" FROM jsonb_to_recordset($1::jsonb) AS x(id text,"currentPriceId" text,"jobId" text,"sourceKey" text,"regularPrice" numeric,"promotionPrice" numeric,"supplierCurrentPrice" numeric,"effectivePrice" numeric,"promotionId" text,"observedAt" timestamp,"recordKind" text,"sourceReference" jsonb) ON CONFLICT ("jobId","sourceKey","currentPriceId") DO NOTHING`,history);
  const ids=currents.map(c=>c.id);
  const currentProjection=`jsonb_build_object('currentPriceId',c.id,'regularPrice',c."regularPrice"::text,'promotionPrice',c."promotionPrice"::text,'supplierCurrentPrice',c."supplierCurrentPrice"::text,'effectivePrice',c."effectivePrice"::text,'validFrom',NULL,'validUntil',NULL,'observedAt',c."observedAt",'pricingContextKey',c."pricingContextKey",'mappingVersion',c."sourcePricing"->>'mappingVersion')`;
  const sourceProjection=`c."sourcePricing" || jsonb_build_object('supplier',$2::text,'importedBy','SUPPLIER_SCRAPING_V3','current',${currentProjection})`;
  await tx.query(`UPDATE "ProductAtShop" p SET price=COALESCE(c."regularPrice",c."effectivePrice"),"offerPrice"=c."effectivePrice","offerPriceSource"='SUPPLIER_SYNC_CURRENT',"offerExpiryDate"=NULL,"sourcePricing"=${sourceProjection},"priceObservedAt"=c."observedAt","updatedAt"=now() FROM "SupplierCurrentPrice" c WHERE c.id=ANY($1::text[]) AND c."priceTierId" IS NULL AND p.id=c."productAtShopId"`,[ids,job.supplier]);
  await tx.query(`UPDATE "PriceTier" p SET price=c."effectivePrice","sourcePricing"=${sourceProjection},"priceObservedAt"=c."observedAt" FROM "SupplierCurrentPrice" c WHERE c.id=ANY($1::text[]) AND p.id=c."priceTierId"`,[ids,job.supplier]);
  await tx.query(`UPDATE "SupplierScrapeRecord" SET review=jsonb_set(review,'{status}','"SYNCED"'::jsonb) WHERE id=ANY($1::text[])`,[rows.map(row=>row.id)]);
  await tx.query('INSERT INTO "SupplierPriceOutbox"("jobId","shopId","productIds") VALUES($1,$2,$3)',[job.id,job.shopId,JSON.stringify(touched)]);
  await tx.query(`UPDATE "SupplierScrapeJob" SET progress=jsonb_set(progress,'{synced}',to_jsonb(COALESCE((progress->>'synced')::int,0)+$2::int)),"updatedAt"=now() WHERE id=$1`,[job.id,rows.length]);
  return {done:false,count:rows.length};
}
