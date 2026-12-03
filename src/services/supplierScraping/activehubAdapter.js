import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { money, stableJson } from '../../../scripts/lib/supplierPricePlan.js';
import { packageSize } from '../../../scripts/lib/productMasterPlan.js';
import { gtin } from '../productBarcodes.js';
import { activehubDirectory, activehubNode, checkActivehubRuntime } from './activehubRuntime.js';
import { supplierAccounts } from './accountConfig.js';
const digest=value=>createHash('sha256').update(stableJson(value)).digest('hex');
const read=async file=>{try{return JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}};
const date=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
export const activehubPreflight=options=>checkActivehubRuntime(options);
export async function buildActivehubCommand({jobDir,resume=false}) {
  await fs.mkdir(jobDir,{recursive:true,mode:0o700});
  const checkpoint=await read(path.join(jobDir,'catalogue.checkpoint.json'));
  return {command:activehubNode(),args:[path.join(activehubDirectory,'scripts/costcutter_catalogue.cjs'),'--output-dir',jobDir,...(resume&&checkpoint?['--resume']:[])],cwd:activehubDirectory,env:await supplierAccounts.load('COSTCUTTER')};
}
export function normalizeActivehub(raw,context={},index=0) {
  const source=raw.source_fields||{},display=typeof source.unitSize==='string'?source.unitSize.match(/^([1-9]\d*)\s*[x×]\s*(.+)$/i):null;
  const units=source.caseSize,unitSize=display?.[2]?.trim()??null;
  const inputProblems=[...(raw.input_problems||[])];
  const code=gtin(source.innerBarcode);
  if(!code)inputProblems.push('missing_or_invalid_gtin');
  if(typeof source.supplierProductCode!=='string'||!/^\d+$/.test(source.supplierProductCode)||typeof source.productDescription!=='string'||!source.productDescription.trim())inputProblems.push('invalid_source_identity');
  if(!display||!Number.isInteger(units)||Number(display[1])!==units||!packageSize(unitSize))inputProblems.push('conflicting_pack_fields');
  const invoice=money(source.cost);
  if(!invoice)inputProblems.push('missing_or_invalid_invoice_cost');
  const observedAt=date(raw.observed_at_utc);
  if(!observedAt)inputProblems.push('missing_observation_time');
  if(!context.storeScope)inputProblems.push('missing_pricing_context');
  return {
    supplier:'COSTCUTTER',sourceProductId:source.supplierProductCode,productName:source.productDescription,barcode:source.innerBarcode??null,caseBarcode:null,code,
    status:'found',regularPrice:invoice,verifiedRegularPrice:null,currentPrice:null,observedCurrentPrice:invoice,rrp:null,
    units,unitSize,packDisplay:source.unitSize,observedAt,ref:{file:'catalogue.checkpoint.json',row:index+1},
    evidence:{sourceProductCode:source.supplierProductCode,supplierCode:source.supplierCode,pricingContext:context,
      matchEvidence:{method:'returned_innerBarcode',barcodeRole:'inner',value:source.innerBarcode},
      // Product Range exposes the retail barcode and case count, but no outer
      // case barcode. A case price does not make its inner barcode a case code.
      barcodeEvidence:{retail:{field:'innerBarcode',role:'inner',value:source.innerBarcode??null},case:{value:null,status:'NOT_EXPOSED'}},
      rawPackaging:{caseSize:source.caseSize,unitSize:source.unitSize},
      rawPricing:{invoiceCost:source.cost,costIncludingRebate:source.costIncludingRebate,rsp:source.rsp,maximumAllowableRsp:source.maximumAllowableRsp,
        vatRate:source.vatRate,costPromotion:source.costPromotion,rspPromotion:source.rspPromotion,basis:'case',currency:'GBP'},
      promotion:null,promotionText:source.costPromotion===true?'Supplier marks this invoice price as promotional; original price and conditions are unknown.':null,
      discovery:raw.discovery,category:source.category,superCategory:source.superCategory,availability:source.availability,
    },
    source:raw,sourceKey:digest([raw.key??[source.supplierCode,source.supplierProductCode,source.innerBarcode,source.caseSize,source.unitSize,source.cost],observedAt]),
    inputProblems:[...new Set(inputProblems)],
  };
}
export async function loadActivehubRecords({jobDir}) {
  const data=await read(path.join(jobDir,'catalogue.checkpoint.json'));
  return (data?.products||[]).map((row,index)=>normalizeActivehub(row,data.pricing_context,index));
}
export async function readActivehubProgress({jobDir}) {
  const checkpointPath=path.join(jobDir,'catalogue.checkpoint.json'),data=await read(checkpointPath);
  const categories=data?.categories||[],completed=categories.filter(c=>c.status==='completed').length;
  const count=data?.products?.length||0,finished=data?.status==='completed';
  return {checkpointPath,status:data?.status||'starting',stopReason:data?.stop_reason||null,
    progress:{total:finished?count:null,processed:count,success:count,failed:0,page:completed,categoriesTotal:categories.length||null,
      cappedCategories:categories.filter(c=>c.capped).length,percent:finished?100:null,etaSeconds:finished?0:null}};
}
