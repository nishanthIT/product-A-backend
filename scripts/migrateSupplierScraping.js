import 'dotenv/config';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
setDefaultAutoSelectFamilyAttemptTimeout(3000);
const live=process.argv.includes('--live-review');
const catalogue=process.argv.includes('--catalogue-sync');
const name=catalogue?'20261121090000_supplier_catalogue_sync':live?'20261120090000_supplier_live_review':'20261114120000_supplier_scraping';
const sql=await fs.readFile(new URL(`../prisma/migrations/${name}/migration.sql`,import.meta.url),'utf8');
const checksum=createHash('sha256').update(sql).digest('hex');
const apply=process.argv.includes('--apply');
const db=new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:10000});
try{
  await db.connect();await db.query(apply?'BEGIN':'BEGIN READ ONLY');
  await db.query("SET LOCAL lock_timeout='5s'");
  const ledger=(await db.query('SELECT checksum,finished_at FROM _prisma_migrations WHERE migration_name=$1 AND rolled_back_at IS NULL',[name])).rows;
  if(ledger.length>1 || (ledger.length&&(!ledger[0].finished_at||ledger[0].checksum!==checksum)))throw new Error('Migration ledger/checksum mismatch');
  const present=(await db.query(catalogue?`SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='SupplierScrapeRecord' AND column_name='editVersion') present`:live?`SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='SupplierScrapeJob' AND column_name='syncStatus') present`:`SELECT to_regclass('public."SupplierScrapeJob"') IS NOT NULL present`)).rows[0].present;
  if(Boolean(ledger.length)!==present)throw new Error('Schema and migration ledger disagree');
  if(apply&&!present){
    await db.query(sql);
    await db.query('INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,finished_at,applied_steps_count) VALUES($1,$2,$3,now(),now(),1)',[randomUUID(),checksum,name]);
  }
  await db.query('COMMIT');console.log(JSON.stringify({migration:name,checksum,mode:apply?'apply':'dry-run',alreadyApplied:present,appliedNow:apply&&!present,priceWrites:0}));
}catch(error){await db.query('ROLLBACK').catch(()=>{});console.error(JSON.stringify({error:error.code||error.message}));process.exitCode=1;}
finally{await db.end();}
