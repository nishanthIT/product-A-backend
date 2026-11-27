import { gtin } from '../productBarcodes.js';
import { packageSize } from '../../../scripts/lib/productMasterPlan.js';
import { money } from '../../../scripts/lib/supplierPricePlan.js';
import { failure } from './core.js';

export const recordFields = r => ({productName:r.productName??'',barcode:r.barcode??'',caseBarcode:r.caseBarcode??null,
  units:r.units??null,unitSize:r.unitSize??'',effectivePrice:r.observedCurrentPrice??r.currentPrice??r.regularPrice??null,
  regularPrice:r.supplier==='DHAMECHA'?r.regularPrice??null:null});
export function validateCorrection(fields,supplier){
  if(!fields||typeof fields!=='object'||Array.isArray(fields))throw failure('Enter the corrected product fields.',400);
  const clean={productName:String(fields.productName??'').trim(),barcode:String(fields.barcode??'').trim(),caseBarcode:fields.caseBarcode?String(fields.caseBarcode).trim():null,
    units:Number(fields.units),unitSize:String(fields.unitSize??'').trim(),effectivePrice:money(fields.effectivePrice),regularPrice:supplier==='DHAMECHA'?money(fields.regularPrice):null};
  if(!clean.productName||clean.productName.length>500)throw failure('Enter a product name of 1–500 characters.',400);
  if(!gtin(clean.barcode))throw failure('Enter a valid retail product barcode, including its check digit.',400);
  if(clean.caseBarcode&&(!gtin(clean.caseBarcode)||gtin(clean.caseBarcode)===gtin(clean.barcode)))throw failure('The case barcode must be valid and different from the retail barcode.',400);
  if(!Number.isSafeInteger(clean.units)||clean.units<1||clean.units>2147483647)throw failure('Enter the number of retail packs in the priced case.',400);
  if(!packageSize(clean.unitSize)||clean.unitSize.length>100)throw failure('Enter the retail pack size, for example 4s, 300g or 4x440ml.',400);
  if(!clean.effectivePrice||(supplier==='DHAMECHA'&&(!clean.regularPrice||Number(clean.effectivePrice)>Number(clean.regularPrice))))throw failure('Enter a valid case price; the current price cannot exceed a known original price.',400);
  return clean;
}
export function effectiveRecord(stored){
  const r={...stored.normalized,id:stored.id,sourceKey:stored.sourceKey};
  const fields=stored.corrections;
  if(!fields||!Object.keys(fields).length)return r;
  const {effectivePrice,regularPrice,_correctedAt,...identity}=fields;
  return {...r,...identity,code:gtin(fields.barcode),status:'found',regularPrice:r.supplier==='DHAMECHA'?regularPrice:effectivePrice,
    currentPrice:r.supplier==='DHAMECHA'?effectivePrice:null,observedCurrentPrice:effectivePrice,
    observedAt:_correctedAt??r.observedAt,
    packDisplay:r.supplier==='BESTWAY'?`${fields.unitSize} × ${fields.units}`:`${fields.units} x ${fields.unitSize}`,
    inputProblems:(r.inputProblems||[]).filter(reason=>!['missing_or_invalid_gtin','missing_or_invalid_invoice_cost','conflicting_pack_fields','ambiguous_packaging','missing_product_name','missing_or_invalid_price','scan_evidence_mismatch','unverified_inner_barcode'].includes(reason)),
    evidence:{...r.evidence,adminCorrection:{version:stored.editVersion,fields,caseBarcodeVerified:Boolean(fields.caseBarcode)}}};
}
