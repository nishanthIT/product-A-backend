import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import { checkLocalFirst } from '../scripts/checkLocalFirst.js';
import { getPrisma, resetDatabase, seedBase, startApp, createCompanyStaff } from './helpers/harness.js';
let db, app, seed, ownerToken, otherToken, adminToken, listId, itemId, editorToken;
const operation = (operationId, kind, input, token = ownerToken, shopId) => app.request('POST', '/lists/sync/operations', { token, shopId, body: { operationId, kind, input } });
before(async () => {
  await resetDatabase(); db = await getPrisma();
  const sql = new pg.Client({connectionString:process.env.TEST_DATABASE_URL}); await sql.connect();
  for (const name of ['20261122120000_local_first_catalog','20261122120000_local_list_sync']) await sql.query(await fs.readFile(new URL(`../prisma/migrations/${name}/migration.sql`,import.meta.url),'utf8'));
  await sql.end();
  seed = await seedBase(db); app = await startApp();
  ownerToken = (await app.login(seed.a.owner.email, seed.password)).token;
  otherToken = (await app.login(seed.b.owner.email, seed.password)).token;
  adminToken = (await app.login(seed.admin.email, seed.password)).token;
  const editor=await createCompanyStaff(db,{email:'sync-editor@company.test',passwordHash:seed.passwordHash,permissions:['catalog.read']});
  editorToken=(await app.login(editor.email,seed.password)).token;
  assert.ok(ownerToken && otherToken && adminToken && editorToken);
});
after(async () => {
  await app?.close(); await db?.$disconnect();
  const {catalogDatabase}=await import('../src/services/catalogSync.js'); await catalogDatabase().end();
});
test('catalog endpoint authenticates and returns complete public canonical payloads', async () => {
  assert.equal((await app.request('GET','/catalog/sync')).status,401);
  const response=await app.request('GET','/catalog/sync?cursor=0&limit=250',{token:ownerToken});
  assert.equal(response.status,200,JSON.stringify(response.body));
  const product=response.body.changes.find(row=>row.productId===seed.product.id).product;
  assert.equal(product.shops[0].priceInput.price,1.25); assert.deepEqual(product.shops[0].priceTiers,[]); assert.deepEqual(product.bundles,[]);
  const empty=await app.request('GET',`/catalog/sync?cursor=${response.body.nextCursor}`,{token:ownerToken});
  assert.equal(empty.body.changes.length,0);
  assert.equal((await app.request('POST','/admin/products/unused/bulk-delete',{token:ownerToken,body:{days:90,productIds:[seed.product.id]}})).status,403);
});
test('cache progress counts follow the same pending-product permissions as download', async () => {
  assert.equal((await app.request('GET', '/catalog/status')).status, 401);
  await db.product.create({ data: { title: 'Pending cache visibility', barcode: 'PENDING-CACHE-STATUS', category: 'USER_SUBMITTED_PENDING' } });
  const total = await db.product.count();
  const owner = await app.request('GET', '/catalog/status', { token: ownerToken });
  const editor = await app.request('GET', '/catalog/status', { token: editorToken });
  assert.equal(owner.status, 200, JSON.stringify(owner.body)); assert.equal(owner.body.totalProducts, total);
  assert.equal(editor.status, 200, JSON.stringify(editor.body)); assert.equal(editor.body.totalProducts, total - 1);
  assert.deepEqual(Object.keys(owner.body).sort(), ['serverTime', 'totalProducts']);
  assert.equal(owner.headers['cache-control'], 'no-store');
});
test('create replay after a lost response preserves the server identity and creates one list', async () => {
  const input={name:'Offline restock',description:'Durable list',localId:'local-list-http'};
  const first=await operation('http-create-operation-0001','create',input);
  assert.equal(first.status,200,JSON.stringify(first.body)); listId=first.body.data.id;
  assert.equal(first.body.mappings['local-list-http'],listId);
  const retry=await operation('http-create-operation-0001','create',input);
  assert.equal(retry.status,200,JSON.stringify(retry.body)); assert.equal(retry.body.data.id,listId);
  assert.equal(await db.list.count({where:{name:input.name}}),1);
  assert.equal((await operation('http-create-operation-0001','create',{...input,name:'Different payload'})).status,409);
});
test('add replay increments only once and resolves the local item identity', async () => {
  const input={listId,productId:seed.product.id,quantity:2,localItemId:'local-item-http'};
  const first=await operation('http-add-operation-0001','add-product',input);
  assert.equal(first.status,200,JSON.stringify(first.body)); itemId=first.body.data.data.listProductId;
  assert.equal(first.body.mappings['local-item-http'],itemId);
  const retry=await operation('http-add-operation-0001','add-product',input);
  assert.equal(retry.status,200,JSON.stringify(retry.body));
  const rows=await db.listProduct.findMany({where:{listId}}); assert.equal(rows.length,1); assert.equal(rows[0].quantity,2);
  assert.equal(retry.body.snapshots.details[listId].products[0].quantity,2);
});
test('explicit purchased replay stays purchased instead of toggling twice', async () => {
  const input={listId,listProductId:itemId,isPurchased:true};
  for(let i=0;i<2;i++) { const res=await operation('http-purchased-operation-0001','toggle-purchased',input); assert.equal(res.status,200,JSON.stringify(res.body)); }
  assert.equal((await db.listProduct.findUnique({where:{id:itemId}})).isPurchased,true);
});
test('another device quantity change produces a conflict and rolls back without a receipt', async () => {
  const first=await operation('http-quantity-device-a-0001','update-quantity',{listId,listProductId:itemId,quantity:5,baseQuantity:2});
  assert.equal(first.status,200,JSON.stringify(first.body));
  const stale=await operation('http-quantity-device-b-0001','update-quantity',{listId,listProductId:itemId,quantity:8,baseQuantity:2});
  assert.equal(stale.status,409,JSON.stringify(stale.body)); assert.equal(stale.body.code,'LIST_CONFLICT');
  assert.equal((await db.listProduct.findUnique({where:{id:itemId}})).quantity,5);
  const receipts=await db.$queryRaw`SELECT count(*)::int n FROM "ListSyncReceipt" WHERE "operationId"='http-quantity-device-b-0001'`;
  assert.equal(receipts[0].n,0);
  const resolved=await operation('http-quantity-device-b-0002','update-quantity',{listId,listProductId:itemId,quantity:8,baseQuantity:5});
  assert.equal(resolved.status,200,JSON.stringify(resolved.body));
});
test('cross-supermarket replay cannot modify another team list', async () => {
  const denied=await operation('http-forbidden-operation-0001','rename',{listId,name:'Unauthorized'},otherToken);
  assert.equal(denied.status,404,JSON.stringify(denied.body));
  assert.equal((await db.list.findUnique({where:{id:listId}})).name,'Offline restock');
});
test('barcode case projection is separate from the canonical cache unit payload', async () => {
  const pack=await db.productPackaging.create({data:{productId:seed.product.id,caseBarcode:'CASE-HTTP-TEST',unitsPerCase:12,packageSize:'330ml',packageSizeKey:'330ml',packing:'case',source:'test',sourceReferences:{}}});
  const price=await db.productAtShop.findFirst({where:{productId:seed.product.id}});
  await db.priceTier.create({data:{productAtShopId:price.id,quantity:12,price:10,packagingId:pack.id}});
  const res=await app.request('GET','/products/barcode/CASE-HTTP-TEST',{token:ownerToken});
  assert.equal(res.status,200,JSON.stringify(res.body));
  assert.equal(res.body.data.shops[0].price,10);
  assert.equal(res.body.catalogProduct.shops[0].price,1.25);
  assert.equal(res.body.catalogProduct.shops[0].priceTiers[0].price,10);
  assert.equal(res.body.catalogProduct.barcodeMatchType,undefined);
  assert.equal(res.body.catalogProduct.matchedPackaging,undefined);
  assert.equal(res.body.catalogProduct.shops[0].priceInput.price,1.25);
});
test('shared-list replay rechecks tracking access and updates the original team list', async () => {
  await db.supermarketOwnership.create({data:{customerId:seed.b.owner.id,shopId:seed.a.shop.id,source:'SYNC_TEST'}});
  const tracking=await db.trackedList.create({data:{listId,userId:seed.b.owner.id,userType:'CUSTOMER'}});
  const result=await operation('http-shared-add-operation-0001','add-product',{listId,productId:seed.product.id,quantity:1},otherToken,seed.a.shop.id);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal((await db.listProduct.findUnique({where:{id:itemId}})).quantity,9);
  await db.trackedList.delete({where:{id:tracking.id}});
  const denied=await operation('http-shared-revoked-0001','rename',{listId,name:'Revoked editor'},otherToken,seed.a.shop.id);
  assert.equal(denied.status,403,JSON.stringify(denied.body));
});
test('move replay preserves one item and both list snapshots', async () => {
  const target=await operation('http-move-target-create-0001','create',{name:'Second destination',localId:'target-local'});
  assert.equal(target.status,200,JSON.stringify(target.body));
  const targetListId=target.body.data.id;
  const input={listId,listProductId:itemId,targetListId};
  const first=await operation('http-move-operation-0001','move-to-list',input);
  assert.equal(first.status,200,JSON.stringify(first.body));
  const retry=await operation('http-move-operation-0001','move-to-list',input);
  assert.equal(retry.status,200,JSON.stringify(retry.body));
  assert.equal(await db.listProduct.count({where:{listId}}),0);
  assert.equal(await db.listProduct.count({where:{listId:targetListId}}),1);
  assert.equal(retry.body.snapshots.details[targetListId].products[0].quantity,9);
});
test('catalog visibility changes are explicit and pending products stay restricted', async () => {
  const p=await db.product.create({data:{title:'Private pending review',category:'USER_SUBMITTED_PENDING'}});
  const res=await app.request('GET','/catalog/sync?cursor=0',{token:editorToken});
  assert.equal(res.status,200,JSON.stringify(res.body)); assert.equal(res.body.visibility,'approved');
  assert.equal(res.body.changes.find(c=>c.productId===p.id).deleted,true);
  const changed=await app.request('GET',`/catalog/sync?cursor=${res.body.nextCursor}&visibility=all`,{token:editorToken});
  assert.equal(changed.status,409,JSON.stringify(changed.body)); assert.equal(changed.body.code,'CATALOG_RESET_REQUIRED');
});
test('identity sync, barcode, ID and search stay available when pricing tables are locked', async () => {
  const locker = new pg.Client({connectionString:process.env.TEST_DATABASE_URL}); await locker.connect();
  await locker.query('BEGIN');
  await locker.query('LOCK TABLE "ProductAtShop","PriceTier","BundlePromotion" IN ACCESS EXCLUSIVE MODE');
  let timeout;
  try {
    const requests = Promise.all([
      '/catalog/sync?cursor=0&projection=identity',
      '/products/barcode/CASE-HTTP-TEST?projection=identity',
      `/products/${seed.product.id}?projection=identity`,
      '/products/search?q=Test%20Cola&projection=identity',
    ].map(route => app.request('GET',route,{token:ownerToken})));
    const results = await Promise.race([requests,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('Identity endpoint waited for a pricing table lock')),3000);})]);
    for(const result of results) {
      assert.equal(result.status,200,JSON.stringify(result.body)); assert.equal(result.body.projection,'identity');
      const products=result.body.changes?.filter(row=>!row.deleted).map(row=>row.product) || (Array.isArray(result.body.data)?result.body.data:[result.body.data]);
      assert.ok(products.length);
      for(const product of products) {
        for(const field of ['rrp','shops','priceTiers','priceInput','bundles','lowestPrice']) assert.equal(Object.hasOwn(product,field),false,field);
        assert.ok(Array.isArray(product.packagingConfigurations));
      }
    }
    const barcode = results[1].body;
    assert.equal(barcode.data.barcodeMatchType,'case');
    assert.equal(barcode.catalogProduct.barcode,seed.product.barcode);
    assert.ok(barcode.catalogProduct.packagingConfigurations.some(p=>p.caseBarcode==='CASE-HTTP-TEST'));
  } finally { clearTimeout(timeout); await locker.query('ROLLBACK'); await locker.end(); }
  for(const route of ['/catalog/sync?projection=unknown','/products/barcode/CASE-HTTP-TEST?projection=unknown','/products/search?q=Cola&projection=unknown']) {
    assert.equal((await app.request('GET',route,{token:ownerToken})).status,400);
  }
});
test('release preflight detects a disabled deletion guard even when all tables exist', async () => {
  const connection = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await connection.connect();
  try {
    const ready = await checkLocalFirst(connection);
    assert.equal(ready.ready, true, JSON.stringify(ready));
    await connection.query('ALTER TABLE "Product" DISABLE TRIGGER paymi_catalog_delete_protection');
    const incomplete = await checkLocalFirst(connection);
    assert.equal(incomplete.ready, false);
    assert.ok(incomplete.missing.triggers.includes('Product.paymi_catalog_delete_protection'));
  } finally {
    await connection.query('ALTER TABLE "Product" ENABLE TRIGGER paymi_catalog_delete_protection'); await connection.end();
  }
});
test('zero prices cannot beat known prices and all-missing products retain their stocking supplier', async () => {
  const product = await db.product.create({ data: { title: 'Zero-price ranking test', barcode: 'ZERO-RANK', rrp: 99 } });
  const supplier = await db.shop.create({ data: { name: 'Unpriced supplier', address: 'Test', mobile: '0', shopType: 'WHOLESALE' } });
  const knownSupplier = await db.shop.create({ data: { name: 'Priced supplier', address: 'Test', mobile: '1', shopType: 'WHOLESALE' } });
  const missing = await db.productAtShop.create({ data: { productId: product.id, shopId: supplier.id, price: 0 } });
  const known = await db.productAtShop.create({ data: { productId: product.id, shopId: knownSupplier.id, price: 4, offerPrice: 0, offerExpiryDate: new Date(Date.now() + 86400000) } });
  const target = await operation('zero-price-list-create-01', 'create', { name: 'Pricing verification', localId: 'local-zero-price' });
  const targetId = target.body.data.id;
  const added = await operation('zero-price-list-add-0001', 'add-product', { listId: targetId, productId: product.id, quantity: 1 });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.data.data.productAtShopId, known.id); assert.equal(added.body.data.data.lowestPrice, 4);
  const comparison = await app.request('GET', `/products/${product.id}/compare`, { token: ownerToken });
  assert.equal(comparison.status, 200);
  assert.equal(comparison.body.shops.find(p => p.productAtShopId === missing.id).effectivePrice, null);
  const noPrices = await db.product.create({ data: { title: 'No supplier price', barcode: 'ZERO-ALL', rrp: 99 } });
  const unpricedStock = await db.productAtShop.create({ data: { productId: noPrices.id, shopId: supplier.id, price: 0 } });
  await db.productAtShop.create({ data: { productId: noPrices.id, shopId: knownSupplier.id, price: 1, outOfStock: true } });
  const unpriced = await operation('zero-price-list-add-0002', 'add-product', { listId: targetId, productId: noPrices.id, quantity: 1 });
  assert.equal(unpriced.status, 200, JSON.stringify(unpriced.body));
  assert.equal(unpriced.body.data.data.lowestPrice, null);
  assert.equal(unpriced.body.data.data.shopName, supplier.name);
  assert.equal(unpriced.body.data.data.productAtShopId, unpricedStock.id);
  const savedItem = unpriced.body.snapshots.details[targetId].products.find(item => item.productId === noPrices.id);
  assert.equal(savedItem.shopId, supplier.id); assert.equal(savedItem.lowestPrice, null);
  const replay = await operation('zero-price-list-add-0002', 'add-product', { listId: targetId, productId: noPrices.id, quantity: 1 });
  assert.equal(replay.body.data.data.listProductId, unpriced.body.data.data.listProductId);
  assert.equal(replay.body.data.data.productAtShopId, unpricedStock.id);
  const unavailable = await db.product.create({ data: { title: 'No stocking supplier', barcode: 'ZERO-NO-STOCK' } });
  await db.productAtShop.create({ data: { productId: unavailable.id, shopId: knownSupplier.id, price: 1, outOfStock: true } });
  const fallback = await operation('zero-price-list-add-0003', 'add-product', { listId: targetId, productId: unavailable.id, quantity: 1 });
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  assert.equal(fallback.body.data.data.shopName, 'Unknown Shop');
  assert.equal(fallback.body.data.data.lowestPrice, null);
});
test('catalog synchronization respects existing catalogue account restrictions', async () => {
  const subjectKey=`CUSTOMER:${seed.a.owner.id}`;
  await db.securityAccountState.create({data:{subjectKey,accountRole:'External Customer',warningIncidentIds:[],blockedAt:new Date()}});
  const response=await app.request('GET','/catalog/sync?cursor=0',{token:ownerToken});
  assert.equal(response.status,403,JSON.stringify(response.body)); assert.equal(response.body.code,'ACCOUNT_SECURITY_BLOCKED');
});
