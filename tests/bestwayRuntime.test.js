import test from 'node:test';
import assert from 'node:assert/strict';
import {createBestwayRuntime} from '../src/services/supplierScraping/bestwayRuntime.js';

function fixture(options={}){
  const calls=[],removed=[];
  const state={scope:'existing-account',session:true,credentials:false,browser:true,report:{status:'ready',stop_reason:'session_verified'},...options};
  const files={
    async access(file){if(file.endsWith('session.json')&&!state.session)throw Error('missing');},
    async mkdir(){},async mkdtemp(prefix){return prefix+'fixture';},
    async readFile(file){if(file.endsWith('.env'))return state.dotenv||'';if(!state.report)throw Error('missing');return JSON.stringify(state.report);},
    async rm(file){removed.push(file);},
  };
  const run=async(file,args,config)=>{
    calls.push({file,args,config});
    if(args.includes('-c')){
      if(state.dependenciesMissing)throw Error('missing deps');
      return {stdout:JSON.stringify({credentials:state.credentials,browser:state.browser})};
    }
    await state.wait;
    if(state.failure)throw Object.assign(Error('secret OAuth URL must not escape'),{stderr:'private password'});
    return {stdout:'private browser output'};
  };
  const runtime=createBestwayRuntime({directory:'/fixture/bestway',environment:{BESTWAY_ACCOUNT_SCOPE:state.scope},files,run});
  return {runtime,state,calls,removed};
}
test('polling checks dependencies without opening a supplier browser and caches the result',async()=>{
  const f=fixture();assert.equal((await f.runtime.check()).code,'RUNTIME_READY');await f.runtime.check();
  assert.equal(f.calls.length,1);assert.ok(f.calls[0].args.includes('-c'));
});
test('missing stable account scope, browser and login config have distinct actionable failures',async()=>{
  for(const [options,code] of [[{scope:''},'ACCOUNT_SCOPE_REQUIRED'],[{browser:false},'BROWSER_MISSING'],[{session:false},'LOGIN_CONFIGURATION_REQUIRED'],[{dependenciesMissing:true},'DEPENDENCIES_MISSING']]){
    const f=fixture(options);assert.equal((await f.runtime.prepare()).code,code);
    assert.ok(!f.calls.some(c=>c.args.includes('--check-session')));
  }
});
test('private credentials can bootstrap a missing session, but only verified prices report ready',async()=>{
  const f=fixture({session:false,credentials:true});assert.equal((await f.runtime.prepare()).code,'SESSION_READY');
  const call=f.calls.find(c=>c.args.includes('--check-session'));assert.ok(call);assert.ok(!call.args.includes('--all-categories'));
  assert.equal(call.config.killSignal,'SIGINT');assert.equal(f.removed.length,1);
});
test('simultaneous Start checks share one login attempt',async()=>{
  let release;const wait=new Promise(r=>{release=r;});const f=fixture({wait});
  const first=f.runtime.prepare(),second=f.runtime.prepare();assert.equal(first,second);release();await first;
  assert.equal(f.calls.filter(c=>c.args.includes('--check-session')).length,1);
});
test('expired login and locked session stay actionable and no process secrets are exposed',async()=>{
  for(const code of ['login_required','already_running','blocked']){
    const f=fixture({failure:true,report:{status:'stopped',stop_reason:code}});const r=await f.runtime.prepare();
    assert.equal(r.available,false);assert.equal(r.code,code);assert.doesNotMatch(JSON.stringify(r),/secret OAuth|private password/);
    assert.equal(f.removed.length,1);
  }
});
test('no report, partial scrape, or failed process can be mistaken for verified login',async()=>{
  for(const options of [{failure:true,report:null},{report:{status:'partial',stop_reason:'limit_reached'}},{failure:true}]){
    const f=fixture(options);assert.equal((await f.runtime.prepare()).available,false);assert.equal(f.removed.length,1);
  }
});
