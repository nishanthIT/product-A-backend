import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bestwayBarcode, bestwayIdentity, money } from '../../../scripts/lib/supplierPricePlan.js';
import { gtin } from '../productBarcodes.js';
import { digest, failure } from './core.js';
import { checkDhamechaRuntime } from './dhamechaRuntime.js';
import { bestwayPython, checkBestwayRuntime } from './bestwayRuntime.js';
import { activehubPreflight, buildActivehubCommand, loadActivehubRecords, readActivehubProgress } from './activehubAdapter.js';
const workspace=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../..');
const bestway=path.join(workspace,'scraped_data/bestway');
const dhamecha=path.join(workspace,'scraped_data/Dhamecha/Golem');
const exists=async p=>fs.access(p).then(()=>true,()=>false);
const json=async p=>{try{return JSON.parse(await fs.readFile(p,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const date=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const size=value=>String(value||'').toLowerCase().replace(/\s/g,'').replaceAll('×','x');
export async function preflight(supplier) {
  if(supplier==='DHAMECHA')return checkDhamechaRuntime();
  if(supplier==='BESTWAY')return checkBestwayRuntime();
  if(supplier==='COSTCUTTER')return activehubPreflight();
  throw failure('Unsupported supplier.',400);
}

export async function buildCommand(supplier,{jobDir,resume=false,barcodes=[]}) {
  await fs.mkdir(jobDir,{recursive:true,mode:0o700});
  if(supplier==='COSTCUTTER')return buildActivehubCommand({jobDir,resume});
  if(supplier==='BESTWAY'){
    const identity=process.env.BESTWAY_ACCOUNT_SCOPE;
    if(!identity)throw failure('Set BESTWAY_ACCOUNT_SCOPE to a stable nonsecret label for the worker login before starting a managed scrape.');
    const contextPath=path.join(jobDir,'account-context.json');
    const old=await json(contextPath);
    if(old&&old.accountScope!==identity)throw failure('The supplier account scope changed. Start a new reviewed job for that account.');
    if(!old)await fs.writeFile(contextPath,JSON.stringify({accountScope:identity}),{mode:0o600,flag:'wx'});
    const checkpoint=path.join(jobDir,'products.checkpoint.json');
    return {command:await bestwayPython(),args:['-u',path.join(bestway,'bestway_scraper.py'),'--all-categories','--limit','0','--max-pages','0','--output',path.join(jobDir,'products.json'),...(resume&&await exists(checkpoint)?['--resume',checkpoint]:[])],cwd:bestway};
  }
  if(supplier!=='DHAMECHA')throw failure('Unsupported supplier.',400);
  const input=path.join(jobDir,'barcodes.txt');
  // A resumed job always uses its original immutable manifest, even if the
  // master catalogue gained or lost products in the meantime.
  if(!await exists(input)){
    const clean=[...new Set(barcodes.filter(b=>gtin(b)))];
    if(!clean.length)throw failure('No verified supplier barcodes are available to scrape.');
    await fs.writeFile(input,clean.join('\n')+'\n',{mode:0o600,flag:'wx'});
    await fs.writeFile(path.join(jobDir,'manifest.json'),JSON.stringify({hash:digest(clean),total:clean.length}),{mode:0o600});
  }else{
    const clean=(await fs.readFile(input,'utf8')).trim().split(/\r?\n/);
    if((await json(path.join(jobDir,'manifest.json')))?.hash!==digest(clean))throw failure('The saved barcode manifest changed.');
  }
  const checkpoint=path.join(jobDir,'products.checkpoint.jsonl');
  return {command:path.join(dhamecha,'scripts/golem-env'),args:[path.join(dhamecha,'barcode_lookup.py'),'--serial',process.env.DHAMECHA_DEVICE_SERIAL||'emulator-5554','--input',input,'--output',path.join(jobDir,'products.json'),...(resume&&await exists(checkpoint)?['--resume']:[])],cwd:dhamecha};
}

export function normalizeBestway(raw,context={},index=0) {
  const barcode=bestwayBarcode(raw),identity=bestwayIdentity(raw);
  const display=String(raw.pack_display||'').match(/^(.+?)\s*[×x]\s*(\d+)\s*$/i);
  const units=raw.units_per_priced_pack??(display?Number(display[2]):null);
  const promotionText=(raw.price_fields||[]).filter(p=>['prodprom','prodoffer'].includes(p.label)).map(p=>p.text).join(' · ')||null;
  const evidence={sourceProductCode:raw.product_code,sku:raw.sku,url:raw.url,depot:context.depot,pricingContext:context,
    promotionText,listingPromotions:raw.listing_promotions??[],rawPricing:{wholesale_price:raw.wholesale_price,rsp:raw.rsp,rrp:raw.rrp,msrp:raw.msrp,por_percent:raw.por_percent,price_fields:raw.price_fields??[],price_excludes_vat:raw.price_excludes_vat,vat_rate_text:raw.vat_rate_text},
    rawPackaging:{pack_size:raw.pack_size,pack_display:raw.pack_display,units_per_priced_pack:raw.units_per_priced_pack}};
  return {supplier:'BESTWAY',sourceProductId:identity.id,productName:raw.name??raw.product_name,barcode:barcode.barcode??raw.barcode,code:barcode.code,
    status:raw.import_ready===false?'source_unresolved':'found',regularPrice:money(raw.wholesale_price),verifiedRegularPrice:null,observedCurrentPrice:money(raw.wholesale_price),currentPrice:null,rrp:null,
    units,unitSize:raw.pack_size,packDisplay:raw.pack_display,observedAt:date(raw.observed_at_utc),ref:{file:'products.checkpoint.json',row:index+1},
    evidence,source:raw,sourceKey:digest([raw.sku,raw.url,raw.observed_at_utc,raw.pack_display]),
    inputProblems:[barcode.reason,identity.reason,raw.currency!=='GBP'?'unsupported_currency':null,!display||size(display[1])!==size(raw.pack_size)||Number(display[2])!==units?'conflicting_pack_fields':null].filter(Boolean)};
}
export function normalizeDhamecha(raw,index=0) {
  const r=raw.result||{},p=r.pricing||{},pack=r.packaging||{},trace=raw.evidence||{};
  const observedAt=date(trace.response?.captured_at);
  return {supplier:'DHAMECHA',sourceProductId:r.product_id,productName:r.product_name,barcode:r.barcode,code:gtin(r.barcode),status:r.status,
    regularPrice:money(p.original_price_1),verifiedRegularPrice:money(p.original_price_1),currentPrice:money(p.product_price),observedCurrentPrice:money(p.product_price),rrp:null,
    units:pack.pack_count,unitSize:pack.unit_size,packDisplay:pack.pack_size,observedAt,ref:{file:'products.checkpoint.jsonl',row:index+1},
    evidence:{sourceProductCode:r.product_id,rawPricing:p,rawPackaging:pack,promotion:r.web_metadata?.promotion??null,promotionName:r.web_metadata?.promotion_name??null,promotionId:r.web_metadata?.promotion_id??null,depot:trace.request?.depot??null,pricingContext:{depot:trace.request?.depot??null}},
    // Only source response/product evidence is persisted; request state may
    // contain account/session details and is deliberately not copied.
    source:{result:r,capture:{barcode:trace.response?.barcode,depot:trace.request?.depot,capturedAt:observedAt}},
    sourceKey:digest([r.barcode,r.product_id,observedAt]),inputProblems:trace.request?.barcode!==r.barcode||trace.response?.barcode!==r.barcode?['scan_evidence_mismatch']:[]};
}
async function dhamechaJournal(jobDir){
  let text;try{text=await fs.readFile(path.join(jobDir,'products.checkpoint.jsonl'),'utf8');}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const lines=text.split('\n');lines.pop(); // incomplete final line is not acknowledged
  return lines.filter(Boolean).map(line=>JSON.parse(line));
}
export async function loadRecords(supplier,{jobDir}) {
  if(supplier==='COSTCUTTER')return loadActivehubRecords({jobDir});
  if(supplier==='BESTWAY'){
    const data=await json(path.join(jobDir,'products.checkpoint.json'));if(!data)return [];
    const account=await json(path.join(jobDir,'account-context.json'));
    return [...(data.products||[]),...(data.unresolved_products||[])].map((r,i)=>normalizeBestway(r,{...data.pricing_context,...account},i));
  }
  return (await dhamechaJournal(jobDir)).map(normalizeDhamecha);
}
export async function readProgress(supplier,{jobDir}) {
  if(supplier==='COSTCUTTER')return readActivehubProgress({jobDir});
  if(supplier==='BESTWAY'){
    const checkpointPath=path.join(jobDir,'products.checkpoint.json'),data=await json(checkpointPath);
    const finished=data?.status==='completed',count=(data?.products?.length||0)+(data?.unresolved_products?.length||0);
    return {checkpointPath,status:data?.status??'starting',stopReason:data?.stop_reason??null,progress:{total:finished?count:null,success:data?.products?.length??0,failed:data?.unresolved_products?.length??0,page:data?.listing_pages?.length??0,percent:finished?100:null,etaSeconds:finished?0:null}};
  }
  const checkpointPath=path.join(jobDir,'products.checkpoint.jsonl'),rows=await dhamechaJournal(jobDir);
  const manifest=await json(path.join(jobDir,'manifest.json')),diagnostics=await json(path.join(jobDir,'products.diagnostics.json'));
  const complete=new Map(rows.filter(r=>['found','not_available'].includes(r.result?.status)).map(r=>[r.result.barcode,r]));
  const total=manifest?.total??null,finished=Boolean(total&&complete.size===total);
  return {checkpointPath,status:finished?'completed':diagnostics?'interrupted':'running',stopReason:diagnostics?.reason??null,
    progress:{total,success:[...complete.values()].filter(r=>r.result.status==='found').length,failed:rows.filter(r=>!['found','not_available'].includes(r.result?.status)).length,
      unavailable:[...complete.values()].filter(r=>r.result.status==='not_available').length,processed:complete.size,page:complete.size,percent:total?Math.round(complete.size/total*100):null,etaSeconds:null}};
}
