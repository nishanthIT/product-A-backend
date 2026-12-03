import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSupplierAccountStore } from '../src/services/supplierScraping/accountConfig.js';
import { supplierRecovery } from '../src/services/supplierScraping/recovery.js';
import { createBestwayRuntime } from '../src/services/supplierScraping/bestwayRuntime.js';

async function fixture(t, legacy='') {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'paymi-supplier-accounts-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const directory=path.join(root,'bestway');await fs.mkdir(directory);await fs.writeFile(path.join(directory,'.env'),legacy);
  const environment={BESTWAY_SCRAPER_DIR:directory,COSTCUTTER_SCRAPER_DIR:directory};
  return {root,directory,environment,store:createSupplierAccountStore({root,environment})};
}
const details={login:'owner@example.test',password:'test-only: spaces # quotes " $',accountScope:'shop-main'};

test('saved credentials override deployment defaults, survive a new worker and are never returned',async t=>{
  const f=await fixture(t,'BESTWAY_EMAIL=old@example.test\nBESTWAY_PASSWORD=old-secret\nBESTWAY_ACCOUNT_SCOPE=old-label\n');
  await f.store.save('BESTWAY',details);
  const account=await f.store.account('BESTWAY');assert.equal(account.login,details.login);assert.equal(account.passwordConfigured,true);assert.equal(account.password,undefined);
  const restarted=createSupplierAccountStore({root:f.root,environment:{...f.environment,BESTWAY_PASSWORD:'stale-secret'}});
  assert.equal((await restarted.load('BESTWAY')).BESTWAY_PASSWORD,details.password);
  assert.equal((await fs.stat(path.join(f.root,'accounts/BESTWAY.json'))).mode&0o777,0o600);
  assert.equal((await fs.stat(path.join(f.root,'accounts'))).mode&0o777,0o700);
  assert.doesNotMatch(JSON.stringify(account),/test-only|old-secret/);
});
test('blank password preserves the saved password, while a replacement removes stale cookies',async t=>{
  const f=await fixture(t);await f.store.save('BESTWAY',details);
  const session=path.join(f.directory,'.bestway_private/session.json');await fs.mkdir(path.dirname(session));await fs.writeFile(session,'private-old-session');
  await f.store.save('BESTWAY',{...details,password:''});assert.equal((await f.store.load('BESTWAY')).BESTWAY_PASSWORD,details.password);await fs.access(session);
  await f.store.save('BESTWAY',{...details,password:'new-test-password'});
  await assert.rejects(fs.access(session),{code:'ENOENT'});
});
test('saved checkpoint supplies a missing label and changing its identity is rejected without modifying credentials',async t=>{
  const f=await fixture(t);await fs.mkdir(path.join(f.root,'saved-job'));await fs.writeFile(path.join(f.root,'saved-job/account-context.json'),JSON.stringify({accountScope:'original-label'}));
  const job={id:'saved-job'};assert.equal((await f.store.account('BESTWAY',job)).accountScope,'original-label');
  await assert.rejects(f.store.save('BESTWAY',details,job),/Stop it before/);
  await f.store.save('BESTWAY',{...details,accountScope:'original-label'},job);
  await assert.rejects(f.store.save('BESTWAY',{...details,login:'different@example.test',accountScope:'original-label'},job),/Stop it before/);
  assert.equal((await f.store.account('BESTWAY')).login,details.login);
});
test('changing accounts needs a new account label and its own password',async t=>{
  const f=await fixture(t);await f.store.save('BESTWAY',details);
  await assert.rejects(f.store.save('BESTWAY',{...details,login:'other@example.test'}),/new account label/);
  await assert.rejects(f.store.save('BESTWAY',{...details,login:'other@example.test',accountScope:'other',password:''}),/password for the new/);
});
test('input cannot set executable paths and missing credentials are reported explicitly',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.store.save('BESTWAY',{...details,BESTWAY_PYTHON:'/tmp/command'}),/Only the supplier/);
  await assert.rejects(f.store.save('BESTWAY',{...details,password:''}),/account password/);
  await assert.rejects(f.store.save('BESTWAY',{...details,login:'a-phone-number'}),/email address/);
  await assert.rejects(f.store.save('COSTCUTTER',{...details,accountScope:'../escape'}),/account label/);
  await assert.rejects(f.store.save('DHAMECHA',details),/Android device/);
});
test('Bestway scope in scraper .env reaches both readiness and the authentication child',async t=>{
  const f=await fixture(t,'BESTWAY_ACCOUNT_SCOPE=dotenv-account\nBESTWAY_EMAIL=test@example.test\nBESTWAY_PASSWORD=fixture-password\n');
  let childEnv;
  const runtime=createBestwayRuntime({environment:f.environment,directory:f.directory,accounts:f.store,run:async(_file,args,options)=>{
    childEnv=options.env;assert.equal(childEnv.BESTWAY_ACCOUNT_SCOPE,'dotenv-account');
    if(args.includes('-c'))return {stdout:JSON.stringify({browser:true,credentials:true})};
    const output=args[args.indexOf('--output')+1];await fs.writeFile(output.replace('.json','.checkpoint.json'),JSON.stringify({status:'ready',stop_reason:'session_verified'}));return {stdout:''};
  }});
  const fromFile=await f.store.load('BESTWAY',{environment:{...f.environment,BESTWAY_ACCOUNT_SCOPE:''}});assert.equal(fromFile.BESTWAY_ACCOUNT_SCOPE,'dotenv-account');
  assert.equal((await runtime.prepare()).code,'SESSION_READY');assert.equal(childEnv.BESTWAY_PASSWORD,'fixture-password');
});
test('worker setup and supplier login have distinct recovery actions',()=>{
  assert.equal(supplierRecovery('DHAMECHA',{code:'ADB_MISSING'}).accountEditable,false);
  assert.match(supplierRecovery('DHAMECHA',{code:'DEPENDENCIES_MISSING'}).action,/will not repair/);
  assert.equal(supplierRecovery('BESTWAY',{code:'login_required'}).category,'account');
  assert.match(supplierRecovery('BESTWAY',{code:'login_required'}).action,/Account details/);
});

test('managed account credentials reach actual worker commands without appearing in command-line arguments',async t=>{
  const f=await fixture(t);await f.store.save('BESTWAY',details);await f.store.save('COSTCUTTER',{...details,login:'fixture-username'});
  const keys=['SUPPLIER_SCRAPE_DATA_DIR','BESTWAY_SCRAPER_DIR','COSTCUTTER_SCRAPER_DIR'];
  const old=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  Object.assign(process.env,f.environment,{SUPPLIER_SCRAPE_DATA_DIR:f.root});
  try {
    const {buildCommand}=await import('../src/services/supplierScraping/adapters.js');
    for(const [key,loginField,passwordField] of [['BESTWAY','BESTWAY_EMAIL','BESTWAY_PASSWORD'],['COSTCUTTER','COSTCUTTER_USERNAME','COSTCUTTER_PASSWORD']]){
      const command=await buildCommand(key,{jobDir:path.join(f.root,`job-${key}`)});
      assert.equal(command.env[passwordField],details.password);assert.ok(command.env[loginField]);assert.ok(!command.args.join(' ').includes(details.password));
    }
  } finally {for(const key of keys)if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];}
});
test('fresh worker readiness sees a newly saved account instead of an old configuration failure',async t=>{
  const f=await fixture(t);
  const runtime=createBestwayRuntime({environment:f.environment,directory:f.directory,accounts:f.store,run:async()=>({stdout:JSON.stringify({browser:true,credentials:true})})});
  assert.equal((await runtime.check()).code,'ACCOUNT_SCOPE_REQUIRED');
  await f.store.save('BESTWAY',details);
  assert.equal((await runtime.check({fresh:true})).code,'RUNTIME_READY');
});
