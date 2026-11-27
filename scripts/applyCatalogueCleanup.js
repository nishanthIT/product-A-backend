// Reviewed data operation only. No migrations, repricing, identity rewrites or merges.
import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import pg from 'pg';
import { gtin } from '../src/services/productBarcodes.js';
import { packageSize } from './lib/productMasterPlan.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const productFields = ['id','title','barcode','caseBarcode','caseSize','packetSize','retailSize'];
const packagingFields = ['id','productId','caseBarcode','caseGtin','unitsPerCase','packageSize','packageSizeKey','packing'];
const stable = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);

// Match PostgreSQL jsonb_build_array text, with an explicit byte-order sort.
export function snapshotFingerprint(rows, fields) {
  return md5([...rows].sort((a,b) => Buffer.compare(Buffer.from(a.id),Buffer.from(b.id)))
    .map(r => md5('[' + fields.map(f => JSON.stringify(r[f] ?? null)).join(', ') + ']')).join(''));
}
async function tableFingerprint(db, table, fields) {
  return (await db.query(`SELECT md5(coalesce(string_agg(md5(jsonb_build_array(${fields.map(quote).join(',')})::text), '' ORDER BY id COLLATE "C"),'')) AS digest FROM ${quote(table)}`)).rows[0].digest;
}

export async function connectDatabase(url) {
  const u = new URL(url);
  net.setDefaultAutoSelectFamily(false);
  const { address } = await dns.lookup(u.hostname,{family:4});
  const remote = !['localhost','127.0.0.1'].includes(u.hostname);
  const db = new pg.Client({host:address, port:Number(u.port || 5432), database:u.pathname.slice(1),
    user:decodeURIComponent(u.username), password:decodeURIComponent(u.password),
    ssl:remote ? {rejectUnauthorized:true,servername:u.hostname} : false,
    connectionTimeoutMillis:20000, query_timeout:180000});
  await db.connect();
  return db;
}

async function foreignKeys(db) {
  return (await db.query(`SELECT c.relname AS "table", a.attname AS column FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=ANY(k.conkey) WHERE k.contype='f' AND k.confrelid='"Product"'::regclass ORDER BY c.relname,a.attname`)).rows;
}

export function validatePlan(plan, snapshot) {
  const existing = new Map(snapshot.products.map(p=>[p.id,p]));
  const ids = new Set(existing.keys()), units = new Set(snapshot.products.map(p=>gtin(p.barcode)).filter(Boolean));
  const cases = new Set([...snapshot.products.map(p=>gtin(p.caseBarcode)), ...snapshot.packaging.map(p=>p.caseGtin)].filter(Boolean));
  const planned = new Map();
  for(const {product:p} of plan.creates) {
    assert.ok(!ids.has(p.id) && gtin(p.barcode) && !units.has(gtin(p.barcode)) && !cases.has(gtin(p.barcode)), 'New barcode already belongs to a product/case');
    assert.ok(packageSize(p.packetSize) && p.title.trim(), 'New product lacks name or retail size');
    ids.add(p.id); units.add(gtin(p.barcode)); planned.set(p.id,p);
  }
  const changed = new Set();
  for(const u of plan.updates) {
    assert.ok(existing.has(u.productId) && !changed.has(u.productId), 'Duplicate or unknown product update');
    assert.ok(Object.keys(u.changes).every(k=>['title','packetSize'].includes(k)), 'Unapproved update field');
    for(const [key,before] of Object.entries(u.before)) assert.deepEqual(existing.get(u.productId)[key],before);
    assert.ok(!u.changes.packetSize || packageSize(u.changes.packetSize), 'Unparseable retail size');
    changed.add(u.productId);
  }
  for(const {before:p,reason} of plan.deletes) {
    assert.ok(existing.has(p.id) && !gtin(p.barcode) && /^test\d+$|^testing$/i.test(p.title.trim()) && !p.stockQuantity && reason==='unreferenced_test_fixture_with_invalid_barcode', 'Deletion is not an approved test fixture');
    assert.ok(!Object.keys(snapshot.refsByProduct[p.id] || {}).length && !changed.has(p.id), 'Deletion has references or overlaps an update');
  }
  const packageIds = new Set(snapshot.packaging.map(p=>p.id));
  const unbarcoded = new Set();
  for(const p of plan.packageCreates) {
    assert.ok(planned.has(p.productId) && !packageIds.has(p.id), 'Only new-product packaging may be inserted');
    assert.ok(Number.isInteger(p.unitsPerCase) && p.unitsPerCase>0 && packageSize(p.packageSize)===p.packageSizeKey && packageSize(planned.get(p.productId).packetSize)===p.packageSizeKey, 'Invalid packaging size/count');
    assert.equal(Boolean(p.caseBarcode),Boolean(p.caseGtin));
    if(p.caseGtin) {
      assert.equal(gtin(p.caseBarcode),p.caseGtin);
      assert.ok(!cases.has(p.caseGtin) && !units.has(p.caseGtin),'Case barcode identity collision');
      cases.add(p.caseGtin);
    } else {
      const k=[p.productId,p.unitsPerCase,p.packageSizeKey].join(':');
      assert.ok(!unbarcoded.has(k),'Duplicate unbarcoded packaging'); unbarcoded.add(k);
    }
    packageIds.add(p.id);
  }
}

async function preservation(db, excludedIds, related) {
  const result = {};
  // Whole row hash protects legacy fields that Prisma does not model.
  result.Product = (await db.query(`SELECT count(*)::int AS count, md5(coalesce(string_agg(h,'' ORDER BY h),'')) AS digest FROM (SELECT md5((to_jsonb(p)-ARRAY['title','packetSize'])::text) AS h FROM "Product" p WHERE NOT(id=ANY($1::text[]))) x`,[excludedIds])).rows[0];
  for(const table of related) {
    result[table]=(await db.query(`SELECT count(*)::int AS count,md5(coalesce(string_agg(h,'' ORDER BY h),'')) AS digest FROM (SELECT md5(to_jsonb(t)::text) h FROM ${quote(table)} t) x`)).rows[0];
  }
  return result;
}

export async function runOperation(db, plan, snapshot, {apply=false,beforeWrite=async()=>{},validated=async()=>{}}={}) {
  validatePlan(plan,snapshot);
  let committed=false;
  try {
    await db.query(apply ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL statement_timeout='120s'");
    if(apply) await db.query('LOCK TABLE "Product", "ProductPackaging" IN SHARE ROW EXCLUSIVE MODE');
    assert.equal(await tableFingerprint(db,'Product',productFields),snapshotFingerprint(snapshot.products,productFields),'Product catalogue changed; create a fresh review');
    assert.equal(await tableFingerprint(db,'ProductPackaging',packagingFields),snapshotFingerprint(snapshot.packaging,packagingFields),'Packaging changed; create a fresh review');
    const deletedIds=plan.deletes.map(r=>r.before.id);
    const refs=await foreignKeys(db);
    if(deletedIds.length) {
      const current=(await db.query(`SELECT * FROM "Product" WHERE id=ANY($1::text[]) ORDER BY id${apply?' FOR UPDATE':''}`,[deletedIds])).rows;
      assert.equal(stable(current),stable(plan.deletes.map(r=>r.before).sort((a,b)=>a.id.localeCompare(b.id))),'Deletion row changed');
      for(const ref of refs) {
        const found=(await db.query(`SELECT count(*)::int AS n FROM ${quote(ref.table)} WHERE ${quote(ref.column)}=ANY($1::text[])`,[deletedIds])).rows[0].n;
        assert.equal(found,0,'Deletion target has live references');
      }
    }
    if(!apply) {await db.query('COMMIT');return {mode:'dry-run',valid:true,summary:plan.summary};}
    const preservationTables=(await db.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename=ANY($1::text[]) ORDER BY tablename`,[[...new Set([...refs.map(r=>r.table),'Shop','PriceTier','ListProduct','ProductPromotion'])].filter(t=>t!=='ProductPackaging')])).rows.map(r=>r.tablename);
    const excludedIds=[...deletedIds,...plan.creates.map(r=>r.product.id)];
    const before=await preservation(db,excludedIds,preservationTables);
    const originalPackages=await tableFingerprint(db,'ProductPackaging',packagingFields);
    await beforeWrite({preservation:before,originalPackages,deletedRows:plan.deletes,updates:plan.updates,creates:plan.creates,packageCreates:plan.packageCreates});
    if(plan.updates.length) {
      const result=await db.query(`UPDATE "Product" p SET title=CASE WHEN x.changes ? 'title' THEN x.changes->>'title' ELSE p.title END,"packetSize"=CASE WHEN x.changes ? 'packetSize' THEN x.changes->>'packetSize' ELSE p."packetSize" END FROM jsonb_to_recordset($1::jsonb) AS x("productId" text,changes jsonb) WHERE p.id=x."productId"`,[JSON.stringify(plan.updates.map(({productId,changes})=>({productId,changes})))]);
      assert.equal(result.rowCount,plan.updates.length);
    }
    if(plan.creates.length) {
      const result=await db.query(`INSERT INTO "Product" (id,title,barcode,"packetSize","caseSize","caseBarcode","retailSize") SELECT id,title,barcode,"packetSize","caseSize","caseBarcode","retailSize" FROM jsonb_to_recordset($1::jsonb) AS x(id text,title text,barcode text,"packetSize" text,"caseSize" text,"caseBarcode" text,"retailSize" text)`,[JSON.stringify(plan.creates.map(r=>r.product))]);
      assert.equal(result.rowCount,plan.creates.length);
    }
    if(plan.packageCreates.length) {
      const result=await db.query(`INSERT INTO "ProductPackaging" (id,"productId","caseBarcode","caseGtin","unitsPerCase","packageSize","packageSizeKey",packing,source,"sourceReferences") SELECT id,"productId","caseBarcode","caseGtin","unitsPerCase","packageSize","packageSizeKey",packing,source,"sourceReferences" FROM jsonb_to_recordset($1::jsonb) AS x(id text,"productId" text,"caseBarcode" text,"caseGtin" text,"unitsPerCase" int,"packageSize" text,"packageSizeKey" text,packing text,source text,"sourceReferences" jsonb)`,[JSON.stringify(plan.packageCreates)]);
      assert.equal(result.rowCount,plan.packageCreates.length);
    }
    if(deletedIds.length) assert.equal((await db.query('DELETE FROM "Product" WHERE id=ANY($1::text[])',[deletedIds])).rowCount,deletedIds.length);
    const after=await preservation(db,excludedIds,preservationTables);
    assert.deepEqual(after,before,'Related data, inventory, prices or untouched product fields changed');
    const updateMap=new Map(plan.updates.map(u=>[u.productId,u.changes]));
    const removed=new Set(deletedIds);
    const expected=snapshot.products.filter(p=>!removed.has(p.id)).map(p=>({...p,...updateMap.get(p.id)})).concat(plan.creates.map(r=>r.product));
    assert.equal(await tableFingerprint(db,'Product',productFields),snapshotFingerprint(expected,productFields),'Final catalogue differs from plan');
    assert.equal(await tableFingerprint(db,'ProductPackaging',packagingFields),snapshotFingerprint([...snapshot.packaging,...plan.packageCreates],packagingFields),'Final packaging differs from plan');
    const result={mode:'apply',valid:true,summary:plan.summary,preservationUnchanged:true,preservation:after,productCount:expected.length,packagingCount:snapshot.packaging.length+plan.packageCreates.length};
    await validated(result);
    await db.query('COMMIT');committed=true;
    return {...result,committed:true};
  } catch(e) {if(!committed) await db.query('ROLLBACK').catch(()=>{});throw e;}
}

async function writePrivate(file, object) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,JSON.stringify(object,null,2)+'\n',{flag:'wx',mode:0o600});
}

async function main() {
  const args=process.argv.slice(2), value=flag=>args[args.indexOf(flag)+1];
  assert.ok(args.includes('--plan') && args.includes('--report'),'Provide --plan and --report');
  const planBytes=await fs.readFile(value('--plan'));
  const plan=JSON.parse(planBytes);
  const snapshotBytes=await fs.readFile(plan.snapshotPath);
  assert.equal(sha(snapshotBytes),plan.snapshotSha256,'Snapshot changed');
  for(const entry of plan.sourceManifest) assert.equal(sha(await fs.readFile(path.join(root,entry.file))),entry.sha256,'Source changed: '+entry.file);
  const reportFile=path.resolve(value('--report'));
  await fs.access(reportFile).then(()=>{throw new Error('Report already exists');},()=>{});
  const snapshot=JSON.parse(snapshotBytes), apply=args.includes('--apply');
  let db, committed=false;
  try {
    db=await connectDatabase(process.env.DATABASE_URL);
    const result=await runOperation(db,plan,snapshot,{apply,
      beforeWrite:data=>writePrivate(reportFile+'.before.json',{planSha256:sha(planBytes),...data}),
      validated:data=>writePrivate(reportFile+'.validated.json',data)});
    committed=Boolean(result.committed);
    await writePrivate(reportFile,{generatedAt:new Date().toISOString(),planSha256:sha(planBytes),...result});
    console.log(JSON.stringify({report:reportFile,...result,preservation:undefined},null,2));
  } catch(e) {console.error(JSON.stringify({code:e.code||'CLEANUP_FAILED',message:e.code?'Database operation failed':e.message,committed}));process.exitCode=1;}
  finally {await db?.end();}
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) await main();
