import { createHash } from 'node:crypto';
import { buildSupplierPricePlan, stableJson, SUPPLIERS, money } from '../../../scripts/lib/supplierPricePlan.js';
import { getEffectivePrice, priceTierUnits } from '../supplierPricing.js';
import { packageSize } from '../../../scripts/lib/productMasterPlan.js';
import { prepareNativeMaster } from './masterPlanning.js';

export const suppliers = Object.freeze({ DHAMECHA: { ...SUPPLIERS.DHAMECHA, key: 'DHAMECHA' }, BESTWAY: { ...SUPPLIERS.BESTWAY, name: 'bestway', key: 'BESTWAY' }, COSTCUTTER: { ...SUPPLIERS.COSTCUTTER, key: 'COSTCUTTER' } });
export const digest = value => createHash('sha256').update(stableJson(value)).digest('hex');
export const failure = (message, status = 409) => Object.assign(new Error(message), { status });
export const terminal = ['COMPLETED', 'PARTIAL', 'STOPPED', 'FAILED', 'SYNCED'];
export const actionable = ['PAUSED', 'INTERRUPTED', 'AUTH_REQUIRED'];
export const pricingFingerprint = row => digest(row && Object.fromEntries(['id','price','offerPrice','offerPriceSource','offerExpiryDate','packagingId','unitsPerPack','quantity','pricedUnitSize','sourcePricing','priceObservedAt','updatedAt'].map(k => [k, row[k] ?? null])));
export const parentConfigurationFingerprint = row => digest(row && Object.fromEntries(['id','productId','shopId','packagingId','unitsPerPack','pricedUnitSize'].map(k => [k, row[k] ?? null])));

export function commandTransition(status, command) {
  if (command === 'pause' && ['QUEUED','RUNNING'].includes(status)) return status === 'QUEUED' ? 'PAUSED' : 'PAUSE_REQUESTED';
  if (command === 'resume' && actionable.includes(status)) return 'QUEUED';
  if (command === 'stop' && ['QUEUED','RUNNING','PAUSE_REQUESTED',...actionable].includes(status)) return ['RUNNING','PAUSE_REQUESTED','INTERRUPTED'].includes(status) ? 'STOP_REQUESTED' : 'STOPPED';
  throw failure(`Cannot ${command} a ${status.toLowerCase()} job.`);
}

// Reuse audited source/GTIN/pack validation. Validate each quantity separately:
// import-time base selection must not reject independent, verified case tiers.
// ActiveHub may add verified master identities/configurations. Existing products
// and unit/case identities remain separate throughout planning and publication.
export function reviewRecords(supplier, records, state) {
  const master=prepareNativeMaster(supplier,records.map((record,i)=>({...record,ref:{file:'job',row:i+1}})),state);
  const sourceRows=master.rows;state=master.state;
  const accepted = new Map(), rejected = new Map();
  const quantities = new Map();
  for (const row of sourceRows) {
    if (!quantities.has(row.units)) quantities.set(row.units, []);
    quantities.get(row.units).push(row);
  }
  for (const rows of quantities.values()) {
    const plan = buildSupplierPricePlan({ records: rows, sourceUnresolved: [] }, { ...state, prices: [], tiers: [] }, { [supplier]: SUPPLIERS[supplier] }, { prepareMaster: false });
    for (const entry of plan.accepted) for (const ref of entry.references) accepted.set(ref.row, entry);
    for (const entry of plan.unresolved) rejected.set(entry.row, entry.reasons);
  }
  const newAssociations=new Map();
  if(supplier==='COSTCUTTER'){
    for(const productId of new Set([...accepted.values()].map(match=>match.productId))){
      if(state.prices.some(price=>price.productId===productId&&price.shopId===suppliers[supplier].id))continue;
      const candidates=sourceRows.map((record,index)=>({record,match:accepted.get(index+1)}))
        .filter(({record,match})=>match?.productId===productId&&record.observedAt&&Number.isFinite(Date.parse(record.observedAt)))
        .sort((a,b)=>a.match.units-b.match.units||String(a.match.packagingId).localeCompare(String(b.match.packagingId))||String(a.record.sourceKey).localeCompare(String(b.record.sourceKey)));
      if(!candidates.length)continue;
      const {record,match}=candidates[0];
      newAssociations.set(productId,{id:`ssp_${digest([suppliers[supplier].id,productId]).slice(0,32)}`,shopId:suppliers[supplier].id,productId,
        price:money(record.observedCurrentPrice??record.regularPrice),packagingId:match.packagingId,unitsPerPack:match.units,
        pricedUnitSize:record.unitSize,priceObservedAt:record.observedAt,sourceKey:record.sourceKey,recordId:record.id});
    }
  }
  const canonical=new Map();
  for(let i=0;i<sourceRows.length;i++){
    const match=accepted.get(i+1),record=sourceRows[i];if(!match)continue;
    const context=record.evidence?.pricingContext??{depot:record.evidence?.depot??null};
    const key=`${match.productId}:${match.units}:${match.packagingId}:${digest(context)}`;
    const previous=canonical.get(key);
    if(previous==null||String(record.sourceKey).localeCompare(String(sourceRows[previous].sourceKey))<0)canonical.set(key,i);
  }
  return sourceRows.map((record, i) => {
    const match = accepted.get(i + 1);
    const reasons = [...(rejected.get(i + 1) || [])];
    let association = match && state.prices.find(p => p.productId === match.productId && p.shopId === suppliers[supplier].id);
    const associationCreate=match&&newAssociations.get(match.productId)||null;
    let createAssociation = false, syntheticAssociation=false;
    if (match && !association) {
      if (supplier !== 'COSTCUTTER') reasons.push('unmatched_supplier_product');
      else {
        const product = state.products.find(p => p.id === match.productId);
        const exactRetailUnit = match.units === 1 && !match.packagingId && packageSize(product?.packetSize) && packageSize(product.packetSize) === packageSize(record.unitSize);
        const knownPack = match.packagingId && state.packaging.some(p => p.id === match.packagingId && p.productId === match.productId && p.unitsPerCase === match.units);
        if (!knownPack && !exactRetailUnit) reasons.push('unverified_new_supplier_packaging');
        else if(!associationCreate)reasons.push('missing_observation_time');
        else {
          association={...associationCreate};syntheticAssociation=true;
          createAssociation=associationCreate.unitsPerPack===match.units&&associationCreate.packagingId===match.packagingId;
        }
      }
    }
    let target = null, priceTierId = null, createTier = false;
    if (association && !createAssociation) {
      if (association.unitsPerPack === match.units && (association.packagingId ?? null) === match.packagingId) target = association;
      else {
        const associatedTiers = state.tiers.filter(t => t.productAtShopId === association.id);
        const tiers = associatedTiers.filter(t => priceTierUnits(t, association.unitsPerPack ?? 1) === match.units
          && (t.packagingId ?? null) === match.packagingId
          && (t.packagingId || (match.units === 1 && t.sourcePricing?.quantityBasis === 'RETAIL_UNITS')));
        if (tiers.length === 1) { target = tiers[0]; priceTierId = target.id; }
        else if (tiers.length > 1) reasons.push('ambiguous_existing_price_configuration');
        else if (associatedTiers.some(t => t.quantity === match.units)) reasons.push('existing_quantity_tier_basis_conflict');
        else {
          const product = state.products.find(p => p.id === match.productId);
          const knownPack = match.packagingId && state.packaging.some(p => p.id === match.packagingId && p.productId === match.productId && p.unitsPerCase === match.units);
          const exactRetailUnit = match.units === 1 && !match.packagingId && packageSize(product?.packetSize) && packageSize(product.packetSize) === packageSize(record.unitSize);
          if (knownPack || exactRetailUnit) {
            createTier = true;
            priceTierId = `sst_${digest([association.id, match.units, match.packagingId]).slice(0,32)}`;
          } else reasons.push('unmatched_existing_price_configuration');
        }
      }
    }
    if (!record.observedAt || !Number.isFinite(Date.parse(record.observedAt))) reasons.push('missing_observation_time');
    if (target && record.observedAt && (target.priceObservedAt || target.updatedAt) && new Date(target.priceObservedAt || target.updatedAt) > new Date(record.observedAt)) reasons.push('newer_existing_price');
    if (target && !priceTierId && target.offerPrice != null && !['DHAMECHA_CURRENT','SUPPLIER_SYNC_CURRENT'].includes(target.offerPriceSource)
        && (!target.offerExpiryDate || new Date(target.offerExpiryDate) > new Date(record.observedAt))) reasons.push('manual_promotion_preserved');
    const regularPrice = supplier === 'DHAMECHA' ? money(record.regularPrice) : null;
    const observed = money(record.observedCurrentPrice ?? (supplier === 'DHAMECHA' ? record.currentPrice : record.regularPrice));
    if (!observed || (supplier === 'DHAMECHA' && !regularPrice)) reasons.push('missing_or_invalid_price');
    // A displayed supplier amount is not a derived multibuy price. Unknown
    // campaign conditions remain evidence; no fabricated validity or discount.
    const promotionPrice = supplier === 'DHAMECHA' && record.evidence?.promotion === true && Number(observed) < Number(regularPrice) ? observed : null;
    const previousPrice = target&&!syntheticAssociation ? (priceTierId ? Number(target.price) : getEffectivePrice(target).price) : null;
    const configurationKey = priceTierId ? `tier:${priceTierId}` : 'base';
    const context = record.evidence?.pricingContext ?? { depot: record.evidence?.depot ?? null };
    const contextTarget = target || (createTier ? association : null);
    const oldDepots = contextTarget?.sourcePricing?.records?.map(r => r.depot).filter(v => v != null) ?? [];
    const oldContext = contextTarget?.sourcePricing?.pricingContext;
    const depot = context.depot ?? record.evidence?.depot;
    if (depot != null && oldDepots.some(old => String(old) !== String(depot))) reasons.push('pricing_context_changed');
    if (oldContext && digest(oldContext) !== digest(context)) reasons.push('pricing_context_changed');
    const pricingContextKey = digest(context);
    const unique=match?`${match.productId}:${match.units}:${match.packagingId}:${pricingContextKey}`:null;
    if(unique&&canonical.get(unique)!==i)reasons.push('duplicate_configuration');
    const labels = Array.isArray(record.evidence?.listingPromotions) ? record.evidence.listingPromotions.filter(value => typeof value === 'string' && value.trim() && !/^\s*POR\b/i.test(value)) : [];
    const text = record.evidence?.promotionText || (labels.length ? labels : null) || record.evidence?.promotionName || null;
    const metadata = { ...record.evidence, observedAt: record.observedAt, validity: 'UNKNOWN', conditions: 'UNVERIFIED', pricingContext: context, ...(priceTierId ? { quantityBasis: 'RETAIL_UNITS' } : {}) };
    const productCreate=match&&master.productCreates.get(match.productId)||null;
    const productUpdate=match&&master.productUpdates.get(match.productId)||null;
    const packagingCreate=match&&master.packagingCreates.get(match.packagingId)||null;
    const caseBarcodeUpdate=match&&master.caseBarcodeUpdates.get(match.packagingId)||null;
    return {
      id: record.id, sourceKey: record.sourceKey, title: record.productName || 'Unresolved supplier product', barcode: record.barcode ?? null,caseBarcode:record.caseBarcode??state.packaging.find(pack=>pack.id===match?.packagingId)?.caseBarcode??null,
      packLabel: record.packDisplay || `${record.units ?? '?'} × ${record.unitSize ?? '?'}`,
      regularPrice, promotionPrice, supplierCurrentPrice: observed, effectivePrice: observed, previousPrice,
      change: createAssociation ? 'New supplier price' : createTier ? 'New quantity' : previousPrice == null ? 'Unmatched' : Number(observed) < previousPrice ? 'Decreased' : Number(observed) > previousPrice ? 'Increased' : 'Unchanged',
      status: reasons.length ? 'BLOCKED' : 'ELIGIBLE', reasons: [...new Set(reasons)], promotionText: typeof text === 'string' ? text : text ? JSON.stringify(text) : null,
      productId: match?.productId ?? null, productAtShopId: association?.id ?? null, priceTierId, packagingId: match?.packagingId ?? null,
      unitsPerPack: record.units, pricedUnitSize: record.unitSize, configurationKey, pricingContextKey, observedAt: record.observedAt,
      createTier, createAssociation, operation: createAssociation ? 'CREATE_ASSOCIATION' : createTier ? 'CREATE_TIER' : priceTierId ? 'UPDATE_TIER' : 'UPDATE_BASE',
      createProduct:Boolean(productCreate),productCreate,productUpdate,createPackaging:Boolean(packagingCreate),packagingCreate,caseBarcodeUpdate,
      associationCreate,dependencySourceKey:syntheticAssociation&&!createAssociation?associationCreate.sourceKey:null,
      expectedFingerprint: target&&!syntheticAssociation ? pricingFingerprint(target) : null,
      expectedParentFingerprint: association && !syntheticAssociation ? parentConfigurationFingerprint(association) : null, metadata, mappingVersion: 'supplier-scraping-v3',
    };
  });
}

export function reviewSummary(rows) {
  return { total: rows.length, eligible: rows.filter(r => r.status === 'ELIGIBLE').length,
    blocked: rows.filter(r => r.status === 'BLOCKED').length, changed: rows.filter(r => r.status === 'ELIGIBLE' && r.change !== 'Unchanged').length,
    unchanged: rows.filter(r => r.status === 'ELIGIBLE' && r.change === 'Unchanged').length, synced: rows.filter(r => r.status === 'SYNCED').length,
    newAssociations: rows.filter(r => r.status === 'ELIGIBLE' && r.operation === 'CREATE_ASSOCIATION').length,
    newTiers: rows.filter(r => r.status === 'ELIGIBLE' && r.operation === 'CREATE_TIER').length,
    newProducts: new Set(rows.filter(r=>r.status==='ELIGIBLE'&&r.productCreate).map(r=>r.productId)).size,
    newPackaging: new Set(rows.filter(r=>r.status==='ELIGIBLE'&&r.packagingCreate).map(r=>r.packagingId)).size,
    caseBarcodeUpdates: new Set(rows.filter(r=>r.status==='ELIGIBLE'&&r.caseBarcodeUpdate).map(r=>r.packagingId)).size };
}

// No raw child stdout, environment variables, headers or source payloads are
// exposed through logs. Operational events are generated by the worker.
export function publicJob(job) {
  if (!job) return null;
  const { checkpoint, review, leaseOwner, leaseUntil, reviewToken, approvedReviewToken, syncRecordIds, ...safe } = job;
  return { ...safe, syncStatus: safe.syncStatus ?? 'IDLE' };
}
