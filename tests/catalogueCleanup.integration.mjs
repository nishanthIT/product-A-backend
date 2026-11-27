// Run explicitly against the isolated cleanup test cluster; excluded from app test glob.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import {runOperation,snapshotFingerprint} from '../scripts/applyCatalogueCleanup.js';

const url=process.env.CLEANUP_TEST_DATABASE_URL;
if(!url || new URL(url).hostname!=='127.0.0.1' || new URL(url).port!=='55439') throw new Error('Use the isolated cleanup test cluster on localhost:55439');
const db=new pg.Client({connectionString:url});
let snapshot,plan;
const unit='5449000000996', another='5010511482313';
before(async()=>{
  await db.connect();
  await db.query(`CREATE TABLE "Product" (id text PRIMARY KEY,title text NOT NULL,barcode text UNIQUE,"packetSize" text,"caseSize" text,"caseBarcode" text,"retailSize" text,rrp numeric,"stockQuantity" integer DEFAULT 0,brand text,img jsonb)`);
  await db.query(await fs.readFile(new URL('../prisma/migrations/20261017170000_product_packaging/migration.sql',import.meta.url),'utf8'));
  await db.query(await fs.readFile(new URL('../prisma/migrations/20261017210000_packaging_without_outer_barcode/migration.sql',import.meta.url),'utf8'));
  await db.query(`CREATE TABLE "ProductAtShop" (id text PRIMARY KEY,"productId" text REFERENCES "Product" ON DELETE CASCADE,price numeric,stock integer)`);
  await db.query(`INSERT INTO "Product" (id,title,barcode,"packetSize",rrp,"stockQuantity",brand,img) VALUES ('one','Coke', $1,'330ml',1.19,15,'Coca-Cola','{"url":"test"}'),('test','TEST99','123',NULL,NULL,0,NULL,NULL)`,[unit]);
  await db.query(`INSERT INTO "ProductAtShop" VALUES ('price','one',12.5,7)`);
  snapshot={products:(await db.query('SELECT * FROM "Product" ORDER BY id')).rows,packaging:[],refsByProduct:{one:{ProductAtShop:1}}};
  plan={summary:{newProductsReady:1,existingProductsToUpdate:1,testProductsToDelete:1},
    creates:[{product:{id:'new',title:'Barratt Fruit Salad — 120 g',barcode:another,packetSize:'120 g',caseSize:'12 × 120 g',caseBarcode:null,retailSize:null}}],
    updates:[{productId:'one',before:{title:'Coke',packetSize:'330ml'},changes:{title:'Coca-Cola (Coke) — 330 ml',packetSize:'330 ml'}}],
    deletes:[{before:snapshot.products.find(p=>p.id==='test'),reason:'unreferenced_test_fixture_with_invalid_barcode'}],
    packageCreates:[{id:'pack',productId:'new',caseBarcode:null,caseGtin:null,unitsPerCase:12,packageSize:'120 g',packageSizeKey:'120g',packing:'12 × 120 g',source:'TEST',sourceReferences:[]}]};
});
after(async()=>{await db.end();});

test('PostgreSQL fingerprints agree for Unicode, quotes, control characters and nulls',async()=>{
  const row={id:'one',title:'Coca-Cola — £1.20\n"hello"\\é',barcode:null};
  const expected=(await db.query(`SELECT md5(md5(jsonb_build_array($1::text,$2::text,$3::text)::text)) AS digest`,[row.id,row.title,row.barcode])).rows[0].digest;
  assert.equal(snapshotFingerprint([row],['id','title','barcode']),expected);
});
test('dry run performs no product, package or related-row writes',async()=>{
  assert.equal((await runOperation(db,plan,snapshot)).valid,true);
  assert.equal((await db.query('SELECT count(*)::int n FROM "Product"')).rows[0].n,2);
  assert.equal((await db.query('SELECT title FROM "Product" WHERE id=\'one\'')).rows[0].title,'Coke');
});
test('stale catalogue aborts before mutations',async()=>{
  await db.query(`UPDATE "Product" SET title='Edited' WHERE id='one'`);
  await assert.rejects(()=>runOperation(db,plan,snapshot,{apply:true}),/catalogue changed/);
  await db.query(`UPDATE "Product" SET title='Coke' WHERE id='one'`);
});
test('a newly referenced deletion target is retained, even with cascading foreign keys',async()=>{
  await db.query(`INSERT INTO "ProductAtShop" VALUES ('late','test',1,2)`);
  await assert.rejects(()=>runOperation(db,plan,snapshot,{apply:true}),/live references/);
  assert.equal((await db.query(`SELECT count(*)::int n FROM "ProductAtShop" WHERE id='late'`)).rows[0].n,1);
  await db.query(`DELETE FROM "ProductAtShop" WHERE id='late'`);
});
test('failure after writes rolls back updates, inserts, packages and deletions',async()=>{
  await assert.rejects(()=>runOperation(db,plan,snapshot,{apply:true,validated:async()=>{throw new Error('simulated validation failure');}}),/simulated validation failure/);
  assert.equal((await db.query('SELECT title FROM "Product" WHERE id=\'one\'')).rows[0].title,'Coke');
  assert.equal((await db.query('SELECT count(*)::int n FROM "Product"')).rows[0].n,2);
  assert.equal((await db.query('SELECT count(*)::int n FROM "ProductPackaging"')).rows[0].n,0);
});
test('apply preserves prices, inventory, original identities and unmodified metadata',async()=>{
  let backedUp=false;
  const result=await runOperation(db,plan,snapshot,{apply:true,beforeWrite:async(data)=>{assert.equal(data.deletedRows.length,1);backedUp=true;}});
  assert.equal(backedUp,true);assert.equal(result.committed,true);assert.equal(result.preservationUnchanged,true);
  assert.equal((await db.query('SELECT count(*)::int n FROM "Product"')).rows[0].n,2);
  const existing=(await db.query(`SELECT * FROM "Product" WHERE id='one'`)).rows[0];
  assert.equal(existing.barcode,unit);assert.equal(existing.rrp,'1.19');assert.equal(existing.stockQuantity,15);assert.equal(existing.brand,'Coca-Cola');
  assert.deepEqual((await db.query('SELECT * FROM "ProductAtShop"')).rows,[{id:'price',productId:'one',price:'12.5',stock:7}]);
  assert.equal((await db.query('SELECT "unitsPerCase" FROM "ProductPackaging"')).rows[0].unitsPerCase,12);
  await assert.rejects(()=>runOperation(db,plan,snapshot,{apply:true}),/catalogue changed/);
});
