import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeBestway,normalizeDhamecha,buildCommand,loadRecords,readProgress } from '../src/services/supplierScraping/adapters.js';
test('actual saved Bestway promotion keeps displayed price and exact raw terms',async()=>{
  const directory=new URL('../../data_suppliers/bestway/',import.meta.url);
  const names=await fs.readdir(directory),name=names.find(n=>n.endsWith('checkpoint.json'));
  const data=JSON.parse(await fs.readFile(new URL(name,directory),'utf8'));
  const raw=data.products.find(p=>p.sku==='788117-1');assert.ok(raw);
  const row=normalizeBestway(raw,data.pricing_context);
  assert.equal(row.observedCurrentPrice,'1.29');assert.equal(row.verifiedRegularPrice,null);assert.equal(row.evidence.promotionText,'Promotion ends 8th Oct');
  assert.equal(row.sourceProductId,'788117-1');assert.deepEqual(row.inputProblems,[]);
});
test('actual Dhamecha multi-price observation preserves established tier and capture evidence',async()=>{
  const lines=(await fs.readFile(new URL('../../data_suppliers/Dhamecha/barcode_products_22_sep.checkpoint.jsonl',import.meta.url),'utf8')).trim().split('\n').map(JSON.parse);
  const raw=lines.find(r=>r.result?.barcode==='5010511482313');assert.ok(raw);
  const row=normalizeDhamecha(raw);assert.equal(row.regularPrice,'8.49');assert.equal(row.observedCurrentPrice,'4.79');assert.equal(row.units,12);assert.equal(row.evidence.promotion,true);
  assert.deepEqual(row.inputProblems,[]);assert.ok(row.observedAt);assert.equal(row.source.evidence,undefined);
});
test('resume retains immutable barcode manifest and tolerates only incomplete journal tail',async()=>{
  const jobDir=await fs.mkdtemp(path.join(os.tmpdir(),'supplier-adapter-'));
  const spec=await buildCommand('DHAMECHA',{jobDir,barcodes:['bad','5010511482313']});
  assert.ok(spec.args.includes('--input'));
  const row={result:{barcode:'5010511482313',status:'found'},evidence:{request:{barcode:'5010511482313'},response:{barcode:'5010511482313'}}};
  await fs.writeFile(path.join(jobDir,'products.checkpoint.jsonl'),JSON.stringify(row)+'\n{"partial":');
  assert.equal((await loadRecords('DHAMECHA',{jobDir})).length,1);
  const resume=await buildCommand('DHAMECHA',{jobDir,resume:true,barcodes:['5029053582979']});assert.ok(resume.args.includes('--resume'));
  assert.equal((await readProgress('DHAMECHA',{jobDir})).progress.total,1);
  await fs.writeFile(path.join(jobDir,'barcodes.txt'),'5029053582979\n');
  await assert.rejects(buildCommand('DHAMECHA',{jobDir,resume:true}),/manifest changed/);
});
