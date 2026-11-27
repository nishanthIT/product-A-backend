import { createHash } from 'node:crypto';
import { gtin } from '../productBarcodes.js';
import { packageSize } from '../../../scripts/lib/productMasterPlan.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);
const add = (map,key,value) => { if(key)map.set(key,[...(map.get(key)||[]),value]); };
// Retail-count spelling differs across suppliers: 4s, 4pk and 4roll identify
// the same count for an already matched retail GTIN. Keep source observations
// and persisted master metadata unchanged.
const retailSize=value=>{const normalized=packageSize(value);return normalized?.replace(/(\d+(?:\.\d+)?)(?:pk|pack|pc|roll)$/,'$1s')??null;};
const nestedSizeCompatible=(source,stored)=>{
  const a=retailSize(source),b=retailSize(stored);if(!a||!b)return false;if(a===b)return true;
  // A retail pack explicitly containing N weighed/measured items agrees with
  // a master that only records N items (for example 5x20g and 5pk). The full
  // source size still defines the new case; a different count cannot match.
  const sourceCount=a.match(/^([1-9]\d*)x\d+(?:\.\d+)?(?:g|ml)$/),storedCount=b.match(/^([1-9]\d*)s$/);
  if(sourceCount&&storedCount&&sourceCount[1]===storedCount[1])return true;
  const total=value=>{const parts=value.split('x'),last=parts.pop().match(/^(\d+(?:\.\d+)?)(g|ml|s)$/);return last?{unit:last[2],amount:parts.reduce((n,p)=>n*Number(p),Number(last[1]))}:null;};
  const at=total(a),bt=total(b);
  return (a.includes('x')&&a.split('x').at(-1)===b)||(at&&bt&&at.unit===bt.unit&&Math.abs(at.amount-bt.amount)<1e-6);
};
const usable = row => row.status === 'found' && !row.inputProblems.length && gtin(row.barcode)
  && row.code === gtin(row.barcode) && row.sourceProductId && row.productName?.trim()
  && row.regularPrice && Number.isInteger(row.units) && row.units > 0 && row.units <= 2147483647 && packageSize(row.unitSize);

// Source observations and caller state stay immutable. Only the resulting plan
// can create master rows, inside the caller's synchronization transaction.
export function prepareNativeMaster(supplier, records, state) {
  const rows=records.map(row=>({...row,inputProblems:[...(row.inputProblems||[])]}));
  const products=state.products.map(row=>({...row})), packaging=state.packaging.map(row=>({...row}));
  const productCreates=new Map(), productUpdates=new Map(), packagingCreates=new Map(), caseBarcodeUpdates=new Map();
  if(supplier!=='COSTCUTTER')return {rows,state,productCreates,productUpdates,packagingCreates,caseBarcodeUpdates};
  for(const row of rows)row.unitSize=retailSize(row.unitSize)||row.unitSize;
  for(const product of products)product.packetSize=retailSize(product.packetSize)||product.packetSize;
  for(const pack of packaging)pack.packageSizeKey=retailSize(pack.packageSizeKey)||pack.packageSizeKey;
  const unitOwners=new Map(), allOwners=new Map(), groups=new Map();
  for(const product of products){add(unitOwners,gtin(product.barcode),product);add(allOwners,gtin(product.barcode),product.id);add(allOwners,gtin(product.caseBarcode),product.id);}
  for(const pack of packaging){add(allOwners,gtin(pack.caseBarcode)||pack.caseGtin,pack.productId);}
  for(const row of rows)add(groups,row.code,row);
  for(const [code,group] of groups){
    const unitMatches=unitOwners.get(code)||[], owners=[...new Set(allOwners.get(code)||[])];
    if(unitMatches.length>1||owners.length>1)continue;
    if(!unitMatches.length&&owners.length){group.forEach(row=>row.inputProblems.push('source_inner_barcode_is_case'));continue;}
    const sizes=new Set(group.map(row=>packageSize(row.unitSize)).filter(Boolean));
    if(sizes.size>1){group.forEach(row=>row.inputProblems.push('conflicting_source_unit_sizes'));continue;}
    const eligible=group.filter(usable).sort((a,b)=>String(a.sourceProductId).localeCompare(String(b.sourceProductId))||String(a.sourceKey).localeCompare(String(b.sourceKey)));
    if(!eligible.length)continue;
    let product=unitMatches[0];
    if(!product){
      const first=eligible[0];
      // A unique valid retail GTIN + consistent retail size identifies one
      // product even when suppliers use different title spelling or pack names.
      product={id:`scp_${hash(code)}`,title:first.productName.trim(),barcode:first.barcode.trim(),packetSize:first.unitSize,
        caseBarcode:null,caseSize:null,retailSize:null,rrp:null,category:typeof first.evidence?.category==='string'?first.evidence.category:null};
      productCreates.set(product.id,product);products.push(product);
      add(unitOwners,code,product);add(allOwners,code,product.id);
    }else if(product.packetSize==null||product.packetSize===''){
      productUpdates.set(product.id,{id:product.id,packetSize:eligible[0].unitSize,expectedPacketSize:product.packetSize??null});
      product.packetSize=eligible[0].unitSize;
    }
    for(const row of eligible){
      const size=packageSize(row.unitSize),stored=packageSize(product.packetSize);
      const knownExact=packaging.some(pack=>pack.productId===product.id&&pack.unitsPerCase===row.units&&pack.packageSizeKey===size);
      if(stored&&stored!==size&&!(row.units>1&&(knownExact||nestedSizeCompatible(row.unitSize,product.packetSize)))){row.inputProblems.push('master_unit_size_mismatch');continue;}
      const outer=row.caseBarcode == null || row.caseBarcode==='' ? null : gtin(row.caseBarcode);
      if(row.caseBarcode&&!outer){row.inputProblems.push('invalid_case_barcode');continue;}
      if(outer===code&&row.units>1){row.inputProblems.push('case_barcode_is_product_barcode');continue;}
      if(outer){
        const otherOwners=(allOwners.get(outer)||[]).filter(id=>id!==product.id);
        const retailOwners=unitOwners.get(outer)||[];
        const otherPacks=packaging.filter(pack=>(pack.caseGtin===outer||gtin(pack.caseBarcode)===outer)
          && (pack.productId!==product.id||pack.unitsPerCase!==row.units||pack.packageSizeKey!==size));
        if(otherOwners.length||retailOwners.length||otherPacks.length){row.inputProblems.push('case_barcode_conflict');continue;}
      }
      if(row.units===1)continue;
      const matches=packaging.filter(pack=>pack.productId===product.id&&pack.unitsPerCase===row.units&&pack.packageSizeKey===size);
      if(matches.length>1)continue; // common matcher explains ambiguity
      if(!matches.length){
        const pack={id:`scpk_${hash([product.id,row.units,size])}`,productId:product.id,caseBarcode:outer?row.caseBarcode.trim():null,
          caseGtin:outer,unitsPerCase:row.units,packageSize:row.unitSize,packageSizeKey:size,packing:row.packDisplay,
          source:'COSTCUTTER_INVOICE_CASE',sourceReferences:group.filter(r=>r.units===row.units&&packageSize(r.unitSize)===size)
            .map(r=>({sourceKey:r.sourceKey,sourceProductCode:r.sourceProductId,innerBarcode:r.barcode,caseBarcode:r.caseBarcode??null,pack:r.evidence?.rawPackaging??{units:r.units,unitSize:r.unitSize}}))};
        packagingCreates.set(pack.id,pack);packaging.push(pack);
        if(outer)add(allOwners,outer,product.id);
      }else if(outer){
        const pack=matches[0], existing=pack.caseGtin||gtin(pack.caseBarcode);
        if(existing&&existing!==outer){row.inputProblems.push('case_barcode_conflict');continue;}
        if(!pack.caseBarcode||!pack.caseGtin){
          if(packagingCreates.has(pack.id)){pack.caseBarcode=row.caseBarcode.trim();pack.caseGtin=outer;}
          else {
            caseBarcodeUpdates.set(pack.id,{id:pack.id,caseBarcode:row.caseBarcode.trim(),caseGtin:outer,expectedCaseBarcode:pack.caseBarcode??null,expectedCaseGtin:pack.caseGtin??null});
            pack.caseBarcode=row.caseBarcode.trim();pack.caseGtin=outer;
          }
          add(allOwners,outer,product.id);
        }
      }
    }
  }
  return {rows,state:{...state,products,packaging},productCreates,productUpdates,packagingCreates,caseBarcodeUpdates};
}
