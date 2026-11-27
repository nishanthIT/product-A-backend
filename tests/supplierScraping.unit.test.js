import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suppliers, commandTransition, reviewRecords, pricingFingerprint, parentConfigurationFingerprint, reviewSummary, publicJob } from '../src/services/supplierScraping/core.js';
import { getEffectivePrice,presentSupplierPrice } from '../src/services/supplierPricing.js';
import { gtin } from '../src/services/productBarcodes.js';
const barcode='5010511482313';
const record=(supplier='BESTWAY',extra={})=>({id:'r',sourceKey:'observation',supplier,sourceProductId:'123',productName:'Verified source',barcode,code:gtin(barcode),status:'found',regularPrice:'8.49',currentPrice:supplier==='DHAMECHA'?'4.79':null,observedAt:'2026-11-14T00:00:00Z',units:1,unitSize:'120g',packDisplay:'120g × 1',ref:{file:'job',row:1},inputProblems:[],evidence:{depot:'810'},...extra});
const state=supplier=>({shops:[{id:suppliers[supplier].id,name:supplier==='BESTWAY'?'Bestway':suppliers[supplier].name,shopType:'WHOLESALE'}],products:[{id:'p',title:'Product',barcode,packetSize:'120g'}],packaging:[],prices:[{id:'pas',shopId:suppliers[supplier].id,productId:'p',price:'9.00',unitsPerPack:1,packagingId:null,updatedAt:'2026-10-01T00:00:00Z'}],tiers:[]});
test('Bestway uses displayed current and preserves unknown original despite promotion text',()=>{
  const r=reviewRecords('BESTWAY',[record('BESTWAY',{evidence:{promotionText:'Promotion ends 8th Oct',rsp:20}})],state('BESTWAY'))[0];
  assert.equal(r.status,'ELIGIBLE');assert.equal(r.regularPrice,null);assert.equal(r.promotionPrice,null);assert.equal(r.effectivePrice,'8.49');
  assert.equal(r.change,'Decreased');assert.equal(r.metadata.validity,'UNKNOWN');
});
test('Dhamecha preserves exact original/current and does not choose alternate tier',()=>{
  const r=reviewRecords('DHAMECHA',[record('DHAMECHA',{packDisplay:'1x120g',evidence:{promotion:true,rawPricing:{product_price_1:'0.01'}}})],state('DHAMECHA'))[0];
  assert.equal(r.status,'ELIGIBLE');assert.equal(r.regularPrice,'8.49');assert.equal(r.promotionPrice,'4.79');assert.equal(r.effectivePrice,'4.79');
});
test('sync never creates an absent supplier association or overwrites manual/newer price',()=>{
  const s=state('BESTWAY');s.prices=[];
  assert.ok(reviewRecords('BESTWAY',[record()],s)[0].reasons.includes('unmatched_supplier_product'));
  s.prices=state('BESTWAY').prices;s.prices[0].offerPrice='3.00';
  assert.ok(reviewRecords('BESTWAY',[record()],s)[0].reasons.includes('manual_promotion_preserved'));
  s.prices[0].updatedAt='2027-01-01';
  assert.ok(reviewRecords('BESTWAY',[record()],s)[0].reasons.includes('newer_existing_price'));
});
test('control states distinguish requested pause from durable paused; terminal jobs cannot resume',()=>{
  assert.equal(commandTransition('RUNNING','pause'),'PAUSE_REQUESTED');assert.equal(commandTransition('PAUSED','resume'),'QUEUED');
  assert.equal(commandTransition('RUNNING','stop'),'STOP_REQUESTED');assert.equal(commandTransition('PAUSED','stop'),'STOPPED');
  assert.equal(commandTransition('INTERRUPTED','stop'),'STOP_REQUESTED');
  assert.throws(()=>commandTransition('COMPLETED','resume'));assert.throws(()=>commandTransition('SYNCING','pause'));
});
test('current projection does not invent Bestway original or discount and manual marker clearing wins',()=>{
  const row={price:8.49,offerPrice:8.49,offerPriceSource:'SUPPLIER_SYNC_CURRENT',sourcePricing:{current:{regularPrice:null,effectivePrice:'8.49',promotionPrice:null}}};
  assert.equal(getEffectivePrice(row).originalPrice,null);assert.equal(getEffectivePrice(row).hasActiveOffer,false);
  assert.equal(getEffectivePrice({...row,price:10,offerPriceSource:null}).price,10);
  const casePrice=presentSupplierPrice({...row,packagingId:'case',unitsPerPack:12},{id:'case',unitsPerCase:12,packageSize:'120g'});
  assert.equal(casePrice.originalPrice,null);assert.equal(casePrice.price,8.49);
});
test('verified dated current promotion expires to its known regular price without history reads',()=>{
  const row={price:8.49,offerPriceSource:'SUPPLIER_SYNC_CURRENT',sourcePricing:{current:{regularPrice:'8.49',promotionPrice:'4.79',effectivePrice:'4.79',validUntil:'2026-11-15T00:00:00Z'}}};
  assert.equal(getEffectivePrice(row,new Date('2026-11-14')).price,4.79);
  assert.equal(getEffectivePrice(row,new Date('2026-11-15')).price,8.49);
});
test('review signatures detect manual changes and preserve insignificant JSON key ordering',()=>{
  assert.notEqual(pricingFingerprint({id:'p',price:1}),pricingFingerprint({id:'p',price:2}));
  assert.equal(pricingFingerprint({price:1,sourcePricing:{a:1,b:2}}),pricingFingerprint({sourcePricing:{b:2,a:1},price:1}));
});

const pack=(units=12)=>({id:`pack${units}`,productId:'p',unitsPerCase:units,packageSizeKey:'120g',packageSize:'120g'});
const caseRecord=(supplier,units=12,extra={})=>record(supplier,{id:`r${units}`,sourceKey:`case${units}`,units,packDisplay:supplier==='DHAMECHA'?`${units}x120g`:`120g × ${units}`,...extra});
test('verified extra quantities create independent deterministic tiers for every supplier',()=>{
  for(const supplier of ['DHAMECHA','BESTWAY','COSTCUTTER']) {
    const s=state(supplier);s.packaging=[pack(6),pack(12)];
    const rows=reviewRecords(supplier,[caseRecord(supplier,6),caseRecord(supplier,12)],s);
    assert.ok(rows.every(r=>r.status==='ELIGIBLE'),JSON.stringify(rows.map(r=>r.reasons)));
    assert.ok(rows.every(r=>r.operation==='CREATE_TIER'&&r.createTier&&r.priceTierId&&r.expectedFingerprint===null));
    assert.ok(rows.every(r=>r.metadata.quantityBasis==='RETAIL_UNITS'&&r.expectedParentFingerprint===parentConfigurationFingerprint(s.prices[0])));
    assert.notEqual(rows[0].priceTierId,rows[1].priceTierId);
    assert.equal(reviewRecords(supplier,[caseRecord(supplier,12)],s)[0].priceTierId,rows[1].priceTierId);
    assert.equal(s.prices[0].unitsPerPack,1);assert.equal(reviewSummary(rows).newTiers,2);
  }
});
test('existing verified tiers update but legacy numeric quantity collisions stay untouched',()=>{
  const s=state('BESTWAY');s.packaging=[pack()];
  s.tiers=[{id:'tier',productAtShopId:'pas',quantity:12,packagingId:'pack12',price:'10.00'}];
  let r=reviewRecords('BESTWAY',[caseRecord('BESTWAY')],s)[0];
  assert.equal(r.operation,'UPDATE_TIER');assert.equal(r.priceTierId,'tier');assert.equal(r.previousPrice,10);assert.equal(r.status,'ELIGIBLE');
  s.tiers[0].packagingId=null;s.prices[0].unitsPerPack=6;
  r=reviewRecords('BESTWAY',[caseRecord('BESTWAY')],s)[0];
  assert.equal(r.status,'BLOCKED');assert.ok(r.reasons.includes('existing_quantity_tier_basis_conflict'));
});
test('retail unit tier keeps case base intact and requires exact master unit size',()=>{
  const s=state('BESTWAY');s.packaging=[pack()];Object.assign(s.prices[0],{unitsPerPack:12,packagingId:'pack12'});
  let r=reviewRecords('BESTWAY',[record()],s)[0];
  assert.equal(r.operation,'CREATE_TIER');assert.equal(r.status,'ELIGIBLE');assert.equal(r.unitsPerPack,1);assert.equal(r.packagingId,null);
  s.tiers=[{id:'unit',productAtShopId:'pas',quantity:1,packagingId:null,price:'2.00',sourcePricing:{quantityBasis:'RETAIL_UNITS'}}];
  r=reviewRecords('BESTWAY',[record()],s)[0];assert.equal(r.operation,'UPDATE_TIER');assert.equal(r.priceTierId,'unit');
  s.tiers=[];s.products[0].packetSize=null;
  r=reviewRecords('BESTWAY',[record()],s)[0];assert.equal(r.status,'BLOCKED');
});
test('verified ActiveHub source creates missing case packaging while conflicting prices remain blocked',()=>{
  const s=state('COSTCUTTER');
  let r=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER')],s)[0];
  assert.equal(r.status,'ELIGIBLE');assert.equal(r.createPackaging,true);assert.equal(r.packagingCreate.unitsPerCase,12);assert.equal(s.packaging.length,0);
  s.packaging=[pack()];
  const rows=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER'),caseRecord('COSTCUTTER',12,{regularPrice:'99.00'})],s);
  assert.ok(rows.every(r=>r.status==='BLOCKED'&&r.reasons.includes('conflicting_source_prices_or_packages')));
});
test('new quantities preserve manual base price and detect changed pricing context',()=>{
  const s=state('BESTWAY');s.packaging=[pack()];Object.assign(s.prices[0],{offerPrice:'1.00',sourcePricing:{pricingContext:{depot:'810'}}});
  assert.equal(reviewRecords('BESTWAY',[caseRecord('BESTWAY')],s)[0].status,'ELIGIBLE');
  const initial=parentConfigurationFingerprint(s.prices[0]);s.prices[0].price='123.00';
  assert.equal(parentConfigurationFingerprint(s.prices[0]),initial);
  s.prices[0].unitsPerPack=2;assert.notEqual(parentConfigurationFingerprint(s.prices[0]),initial);
  s.prices[0].sourcePricing.pricingContext.depot='999';
  assert.ok(reviewRecords('BESTWAY',[caseRecord('BESTWAY')],s)[0].reasons.includes('pricing_context_changed'));
});
test('ActiveHub can review a new supplier association only for a unique existing verified configuration',()=>{
  const s=state('COSTCUTTER');s.prices=[];s.packaging=[pack(),pack(6)];
  const r=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER')],s)[0];
  assert.equal(r.status,'ELIGIBLE');assert.equal(r.operation,'CREATE_ASSOCIATION');assert.ok(r.productAtShopId.startsWith('ssp_'));
  assert.equal(r.expectedFingerprint,null);assert.equal(r.expectedParentFingerprint,null);assert.equal(r.priceTierId,null);
  assert.equal(reviewSummary([r]).newAssociations,1);
  const multiple=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER'),caseRecord('COSTCUTTER',6)],s);
  assert.ok(multiple.every(r=>r.status==='ELIGIBLE'));assert.equal(multiple.find(r=>r.unitsPerPack===6).createAssociation,true);assert.equal(multiple.find(r=>r.unitsPerPack===12).createTier,true);
  s.products=[];s.packaging=[];
  assert.equal(reviewRecords('COSTCUTTER',[record('COSTCUTTER')],s)[0].createProduct,true);
});
test('public jobs hide review approval tokens and expose an independent sync state',()=>{
  const job=publicJob({id:'job',status:'RUNNING',reviewToken:'secret',approvedReviewToken:'approval',checkpoint:{private:true}});
  assert.deepEqual(job,{id:'job',status:'RUNNING',syncStatus:'IDLE'});
});
test('ActiveHub creates new products and missing nested case quantities without inventing outer barcodes',()=>{
 const s=state('COSTCUTTER');s.products=[];s.prices=[];
 const rows=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',7,{unitSize:'4s',packDisplay:'7 x 4s'}),caseRecord('COSTCUTTER',12,{unitSize:'4s',packDisplay:'12 x 4s'})],s);
 assert.ok(rows.every(r=>r.status==='ELIGIBLE'));assert.equal(rows[0].productCreate.packetSize,'4s');assert.equal(rows[0].packagingCreate.unitsPerCase,7);assert.equal(rows[0].packagingCreate.caseBarcode,null);assert.equal(rows[1].createTier,true);assert.equal(rows[1].unitsPerPack,12);assert.equal(rows[1].pricedUnitSize,'4s');
});
test('a retail barcode is never repurposed as a case barcode',()=>{const s=state('COSTCUTTER');const r=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',7,{caseBarcode:barcode})],s)[0];assert.equal(r.status,'BLOCKED');assert.ok(r.reasons.includes('case_barcode_is_product_barcode'));});
test('ActiveHub matches count spellings and evidenced nested multipacks while preserving master metadata',()=>{
 const s=state('COSTCUTTER');s.products[0].packetSize='4pk';s.prices=[];
 const r=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',7,{unitSize:'4s',packDisplay:'7 x 4s'})],s)[0];assert.equal(r.status,'ELIGIBLE');assert.equal(r.packagingCreate.unitsPerCase,7);assert.equal(s.products[0].packetSize,'4pk');
 s.products[0].packetSize='440ml';const nested=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',6,{unitSize:'4x440ml',packDisplay:'6x4x440ml'})],s)[0];assert.equal(nested.status,'ELIGIBLE');assert.equal(nested.packagingCreate.packageSize,'4x440ml');
 s.products[0].packetSize='56g';assert.equal(reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',18,{unitSize:'50g',packDisplay:'18x50g'})],s)[0].status,'BLOCKED');
});
test('ActiveHub accepts explicit inner weights or volumes for an equal retail item count only',()=>{
 for(const [stored,source] of [['5pk','5x20g'],['10s','10x7.5g'],['4 pack','4x330ml']]){
  const s=state('COSTCUTTER');s.products[0].packetSize=stored;s.prices=[];
  const input=caseRecord('COSTCUTTER',6,{unitSize:source,packDisplay:`6x${source}`});
  const before=structuredClone({s,input});const r=reviewRecords('COSTCUTTER',[input],s)[0];
  assert.equal(r.status,'ELIGIBLE');assert.equal(r.packagingCreate.unitsPerCase,6);
  assert.equal(r.packagingCreate.packageSize,source);assert.equal(r.pricedUnitSize,source);
  assert.equal(r.productUpdate,null);assert.deepEqual({s,input},before);
 }
 const s=state('COSTCUTTER');s.products[0].packetSize='5pk';s.prices=[];
 const mismatch=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',6,{unitSize:'4x20g',packDisplay:'6x4x20g'})],s)[0];
 assert.equal(mismatch.status,'BLOCKED');assert.ok(mismatch.reasons.includes('master_unit_size_mismatch'));
 // A single supplier sale unit must not silently turn a known 440ml item
 // into an 18-pack solely because the per-item volume agrees.
 s.products[0].packetSize='440ml';const ambiguous=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',1,{unitSize:'18x440ml',packDisplay:'1x18x440ml'})],s)[0];
 assert.equal(ambiguous.status,'BLOCKED');assert.ok(ambiguous.reasons.includes('master_unit_size_mismatch'));
});
test('ActiveHub normalizes equal roll counts without changing master metadata or accepting unequal counts',()=>{
 const s=state('COSTCUTTER');s.products[0].packetSize='4 ROLLS';s.prices=[];
 const r=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',6,{unitSize:'4s',packDisplay:'6x4s'})],s)[0];
 assert.equal(r.status,'ELIGIBLE');assert.equal(r.packagingCreate.packageSize,'4s');assert.equal(s.products[0].packetSize,'4 ROLLS');assert.equal(r.productUpdate,null);
 const mismatch=reviewRecords('COSTCUTTER',[caseRecord('COSTCUTTER',6,{unitSize:'6s',packDisplay:'6x6s'})],s)[0];
 assert.equal(mismatch.status,'BLOCKED');assert.ok(mismatch.reasons.includes('master_unit_size_mismatch'));
});
