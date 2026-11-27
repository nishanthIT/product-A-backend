import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPriceSyncStore, buildQuantityPrices } from '../scripts/lib/priceSyncStore.js';
pg.types.setTypeParser(1114, value => new Date(value.replace(' ', 'T') + 'Z'));

const url = process.env.PRICE_SYNC_TEST_DATABASE_URL;
if (!url || !['localhost','127.0.0.1'].includes(new URL(url).hostname) || !new URL(url).pathname.includes('test')) throw new Error('A disposable local PRICE_SYNC_TEST_DATABASE_URL is required.');
const schema = `sync_test_${randomUUID().replaceAll('-', '')}`;
const admin = new pg.Pool({ connectionString: url });
const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema} -c timezone=UTC`, max: 8 });
const store = createPriceSyncStore({ pool: db });
const suppliers = ['dhamecha','united','bestway','booker','parfetts'];
const barcode = '9322214007806';
const observedAt = '2026-11-18T12:00:00Z';
const normalized = (supplier='united', extra={}) => ({ barcode, supplier, branch:null, source:'SHOPCONTROL', unitPrice:'5.33', quantityPrices:[{quantity:6,price:'31.99'}], observedAt, name:'Wine', sku:'sku', outOfStock:false, ...extra });
let run = 0;
const sync = (productId, supplier='united', product=normalized(supplier), extra={}) => store.syncProduct({ productId, barcode:product.barcode, supplier, product, runId:`run-${++run}`, ...extra });
const query = (sql, values=[]) => db.query(sql, values);
before(async () => {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await query(`CREATE TABLE "Shop"(id text PRIMARY KEY,name text,"shopType" text);
    CREATE TABLE "Product"(id text PRIMARY KEY,title text,barcode text UNIQUE,"caseBarcode" text,"packetSize" text);
    CREATE TABLE "ProductPackaging"(id text PRIMARY KEY,"productId" text REFERENCES "Product"(id),"unitsPerCase" int);
    CREATE TABLE "ProductAtShop"(id text PRIMARY KEY,"shopId" text REFERENCES "Shop"(id),"productId" text REFERENCES "Product"(id),price numeric NOT NULL,"offerPrice" numeric,"offerPriceSource" text CHECK("offerPriceSource" IS NULL OR "offerPriceSource"='DHAMECHA_CURRENT'),"offerExpiryDate" timestamp,"unitsPerPack" int,"packagingId" text,"pricedUnitSize" text,"sourcePricing" jsonb,"priceObservedAt" timestamp,"updatedAt" timestamp DEFAULT now(),"outOfStock" boolean DEFAULT false,"inHandStock" int,"card_aiel_number" text,UNIQUE("shopId","productId"));
    CREATE TABLE "PriceTier"(id text PRIMARY KEY,"productAtShopId" text REFERENCES "ProductAtShop"(id),quantity int NOT NULL,price numeric NOT NULL,"packagingId" text,"sourcePricing" jsonb,"priceObservedAt" timestamp, UNIQUE("productAtShopId",quantity));
    CREATE TABLE "ListProduct"(id text PRIMARY KEY,"productAtShopId" text,quantity int);`);
  await query(await fs.readFile(new URL('../prisma/migrations/20261114120000_supplier_scraping/migration.sql', import.meta.url), 'utf8'));
  for (const supplier of suppliers) await query('INSERT INTO "Shop" VALUES($1,$2,\'WHOLESALE\')',[supplier,supplier[0].toUpperCase()+supplier.slice(1)]);
  await query(`INSERT INTO "Product" VALUES('p','Wine',$1,NULL,NULL),('alias','Alias','09322214007806',NULL,NULL),('bad','Bad','123',NULL,NULL),('empty','Empty',NULL,NULL,NULL)`, [barcode]);
  await store.initialize({suppliers});
});
after(async()=>{await db.end();await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();});

test('streaming catalogue groups GTIN aliases and skips invalid/missing barcodes', async()=>{
  const rows=[];for await(const row of store.iterateBarcodes({batchSize:1}))rows.push(row);
  assert.equal(rows.filter(row=>row.status==='ambiguous').length,1);assert.equal(rows.filter(row=>row.status==='invalid').length,2);
  assert.equal(rows.find(row=>row.status==='ambiguous').duplicateCount,1);
  await query('DELETE FROM "Product" WHERE id=\'alias\'');
  const single=[];for await(const row of store.iterateBarcodes({barcode}))single.push(row);
  assert.equal(single[0].productId,'p');assert.equal(single[0].status,'valid');
  assert.equal(single[0].barcode,barcode,'API queries retain the original EAN-13, not padded GTIN-14');
});

test('dry run makes no writes; all five shops get one association and explicit case tier', async()=>{
  const dry=await sync('p','united',normalized(),{dryRun:true});assert.equal(dry.status,'created');
  assert.equal((await query('SELECT count(*)::int n FROM "ProductAtShop"')).rows[0].n,0);
  for(const supplier of suppliers){const result=await sync('p',supplier);assert.equal(result.counts.associationsCreated,1);assert.equal(result.counts.quantityPricesCreated,1);}
  assert.equal((await query('SELECT count(*)::int n FROM "ProductAtShop"')).rows[0].n,5);
  assert.equal((await query('SELECT count(*)::int n FROM "PriceTier"')).rows[0].n,5);
  assert.equal((await query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n,0);
  const timestamp=(await query(`SELECT to_char("observedAt",'YYYY-MM-DD"T"HH24:MI:SS') AS utc FROM "SupplierCurrentPrice" LIMIT 1`)).rows[0].utc;
  assert.equal(timestamp,observedAt.slice(0,19),'UTC observation times must not shift with the Node host timezone');
});

test('unchanged prices add no history and committed receipt replays original counts',async()=>{
  const result=await sync('p');assert.equal(result.status,'unchanged');assert.equal(result.counts.unitPricesUnchanged,1);assert.equal(result.counts.quantityPricesUnchanged,1);
  const changed=normalized('united',{unitPrice:'5.20',quantityPrices:[{quantity:6,price:'31.20'}],observedAt:'2026-11-18T13:00:00Z'});
  const applied=await sync('p','united',changed,{runId:'receipt'});assert.equal(applied.counts.priceChanges,2);assert.equal(applied.counts.historyEntries,2);
  assert.equal(applied.compatibilityProjected,true);
  const published=(await query('SELECT price,"sourcePricing" FROM "ProductAtShop" WHERE "shopId"=\'united\' AND "productId"=\'p\'')).rows[0];
  assert.equal(Number(published.price),5.20);
  assert.equal(published.sourcePricing.shopControl.product.unitPrice,'5.20');
  assert.equal(Number((await query('SELECT t.price FROM "PriceTier" t JOIN "ProductAtShop" p ON p.id=t."productAtShopId" WHERE p."shopId"=\'united\' AND p."productId"=\'p\' AND t.quantity=6')).rows[0].price),31.20);
  const replay=await sync('p','united',changed,{runId:'receipt'});assert.deepEqual({...replay,replayed:undefined},{...applied,replayed:undefined});assert.equal(replay.replayed,true);
  assert.equal((await query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n,2);
  const history=(await query('SELECT "sourceReference" FROM "SupplierPriceHistory" ORDER BY "effectivePrice"')).rows;
  assert.equal(history[0].sourceReference.previousPrice,'5.33');assert.equal(history[0].sourceReference.updatedPrice,'5.20');
});

test('case-priced bases and saved list quantities stay intact; unit tier and multiple case tiers update',async()=>{
  await query(`INSERT INTO "Product"(id,title,barcode) VALUES('case','Case product','5010511482313');
    INSERT INTO "ProductPackaging" VALUES('pack6','case',6),('pack12','case',12);
    INSERT INTO "ProductAtShop"(id,"shopId","productId",price,"unitsPerPack","packagingId","updatedAt","inHandStock","card_aiel_number") VALUES('case-pas','united','case',40,6,'pack6','2026-01-01',17,'A2');
    INSERT INTO "PriceTier"(id,"productAtShopId",quantity,price,"packagingId") VALUES('tier12','case-pas',12,75,'pack12');
    INSERT INTO "ListProduct" VALUES('list','case-pas',2);`);
  const result=await sync('case','united',normalized('united',{barcode:'5010511482313',quantityPrices:[{quantity:6,price:'31.99'},{quantity:12,price:'62.00'}]}));
  assert.equal(result.counts.priceChanges,2);assert.equal(result.counts.quantityPricesCreated,1);
  const parent=(await query('SELECT * FROM "ProductAtShop" WHERE id=\'case-pas\'')).rows[0];assert.equal(Number(parent.price),31.99);assert.equal(parent.unitsPerPack,6);assert.equal(parent.packagingId,'pack6');assert.equal(parent.inHandStock,17);assert.equal(parent.card_aiel_number,'A2');
  const unit=(await query('SELECT * FROM "PriceTier" WHERE "productAtShopId"=\'case-pas\' AND quantity=1')).rows[0];assert.equal(Number(unit.price),5.33);assert.equal(unit.sourcePricing.quantityBasis,'RETAIL_UNITS');assert.equal(unit.packagingId,null);
  assert.equal((await query('SELECT quantity FROM "ListProduct" WHERE id=\'list\'')).rows[0].quantity,2);
});

test('another branch gets independent current prices without replacing published branch',async()=>{
  const product=normalized('booker',{branch:'2',unitPrice:'4.00',quantityPrices:[{quantity:6,price:'24.00'}],observedAt:'2026-11-18T14:00:00Z'});
  const result=await sync('p','booker',product,{branch:'2'});assert.equal(result.compatibilityProjected,false);assert.equal(result.reason,'other_branch_projection_preserved');
  const parent=(await query('SELECT * FROM "ProductAtShop" WHERE "shopId"=\'booker\'')).rows[0];assert.equal(Number(parent.price),5.33);assert.equal(parent.sourcePricing.shopControl.context.branch,null);
  assert.equal((await query('SELECT count(*)::int n FROM "SupplierCurrentPrice" WHERE "shopId"=\'booker\'')).rows[0].n,4);
});

test('stale source and inconsistent quantities cannot overwrite valid data',async()=>{
  assert.equal((await sync('p')).reason,'newer_existing_price_preserved');
  assert.throws(()=>buildQuantityPrices(normalized('united',{quantityPrices:[{quantity:6,price:'31.99'},{quantity:6,price:'29.00'}]})),/different prices/);
  const mismatch=await sync('p','united',normalized('united',{barcode:'5010511482313'}));assert.equal(mismatch.status,'skipped');
});

test('concurrent runs create no duplicate associations or tiers',async()=>{
  await query(`INSERT INTO "Product"(id,title,barcode) VALUES('parallel','Parallel','5000112546415')`);
  const product=normalized('parfetts',{barcode:'5000112546415'});
  const results=await Promise.all([sync('parallel','parfetts',product),sync('parallel','parfetts',product)]);
  assert.equal(results.reduce((sum,r)=>sum+r.counts.associationsCreated,0),1);
  assert.equal((await query('SELECT count(*)::int n FROM "PriceTier" t JOIN "ProductAtShop" p ON p.id=t."productAtShopId" WHERE p."productId"=\'parallel\'')).rows[0].n,1);
});

test('lost commit acknowledgement reconciles durable receipt without duplicate history',async()=>{
  let lose=true;
  const wrapper={query:(...args)=>db.query(...args),options:db.options,async connect(){const client=await db.connect();return {release:()=>client.release(),async query(sql,...args){const result=await client.query(sql,...args);if(sql==='COMMIT'&&lose){lose=false;throw Object.assign(new Error('simulated acknowledgement loss'),{code:'ECONNRESET'});}return result;}};}};
  const crashing=createPriceSyncStore({pool:wrapper});await crashing.initialize({suppliers:['bestway']});
  const product=normalized('bestway',{unitPrice:'5.00',quantityPrices:[{quantity:6,price:'30.00'}],observedAt:'2026-11-18T14:00:00Z'});
  const args={productId:'p',barcode,supplier:'bestway',product,runId:'lost-commit'};
  await assert.rejects(crashing.syncProduct(args),{code:'PRICE_SYNC_COMMIT_UNKNOWN'});
  const before=(await query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n;
  const recovered=await crashing.syncProduct(args);assert.equal(recovered.replayed,true);assert.equal(recovered.counts.priceChanges,2);
  assert.equal((await query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n,before);
});

test('unknown legacy quantity basis and active manual promotion are preserved',async()=>{
  await query(`INSERT INTO "Product"(id,title,barcode) VALUES('legacy','Legacy','5010338012922');
    INSERT INTO "ProductAtShop"(id,"shopId","productId",price,"unitsPerPack","updatedAt") VALUES('legacy-pas','united','legacy',30,6,'2026-01-01');
    INSERT INTO "PriceTier"(id,"productAtShopId",quantity,price) VALUES('legacy-tier','legacy-pas',6,150);`);
  const legacy=await sync('legacy','united',normalized('united',{barcode:'5010338012922',quantityPrices:[{quantity:12,price:'62.00'}]}));
  assert.equal(legacy.status,'updated'); // An unrelated legacy quantity-six tier is retained.
  assert.equal(Number((await query('SELECT price FROM "PriceTier" WHERE id=\'legacy-tier\'')).rows[0].price),150);
  await query(`UPDATE "PriceTier" SET quantity=12 WHERE id='legacy-tier'`).catch(()=>{});
  await query(`UPDATE "ProductAtShop" SET "offerPrice"=20,"offerExpiryDate"='2027-01-01' WHERE id='legacy-pas'`);
  const preserved=await sync('legacy','united',normalized('united',{barcode:'5010338012922',observedAt:'2026-11-18T15:00:00Z'}));
  assert.equal(preserved.reason,'manual_promotion_preserved');
});

test('a failed history insert rolls back the whole product transaction',async()=>{
  const before=(await query('SELECT price,"sourcePricing" FROM "ProductAtShop" WHERE "shopId"=\'parfetts\' AND "productId"=\'p\'')).rows[0];
  await query(`CREATE FUNCTION reject_sync_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected history failure'; END $$;
    CREATE TRIGGER reject_sync_history BEFORE INSERT ON "SupplierPriceHistory" FOR EACH ROW EXECUTE FUNCTION reject_sync_history()`);
  try {
    await assert.rejects(sync('p','parfetts',normalized('parfetts',{unitPrice:'4.00',quantityPrices:[{quantity:6,price:'24.00'}],observedAt:'2026-11-18T15:00:00Z'})),/injected history failure/);
    const after=(await query('SELECT price,"sourcePricing" FROM "ProductAtShop" WHERE "shopId"=\'parfetts\' AND "productId"=\'p\'')).rows[0];assert.deepEqual(after,before);
  } finally {await query('DROP TRIGGER reject_sync_history ON "SupplierPriceHistory"');}
});

test('completed-run receipt cleanup preserves prices, history, and other run receipts', async()=>{
  const parent=(await query('SELECT * FROM "ProductAtShop" WHERE "shopId"=\'united\' AND "productId"=\'p\'')).rows[0];
  const oldReceipts=Object.keys(parent.sourcePricing.priceSyncReceipts);
  assert.ok(oldReceipts.length>1);
  const history=(await query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n;
  await store.completeRun({runId:'receipt',suppliers:['united'],branches:{united:null}});
  const after=(await query('SELECT * FROM "ProductAtShop" WHERE id=$1',[parent.id])).rows[0];
  assert.equal(after.price,parent.price);
  assert.equal(Object.keys(after.sourcePricing.priceSyncReceipts).length,oldReceipts.length-1);
  assert.deepEqual(after.sourcePricing.shopControl,parent.sourcePricing.shopControl);
  assert.equal((await query('SELECT count(*)::int n FROM "SupplierPriceHistory"')).rows[0].n,history);
});
