import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { supplierAccounts, supplierDirectory } from './accountConfig.js';
export const activehubDirectory=supplierDirectory('COSTCUTTER');
const execute=promisify(execFile);
const result=(available,code,prerequisite)=>({available,code,prerequisite});
const messages={
  login_required:'ActiveHub needs sign-in. Enter your ActiveHub username and password in Account details. If sign-in still fails, complete any verification in the worker browser and check Product Range access.',
  account_prices_unavailable:'ActiveHub opened, but account invoice prices could not be verified. Check access to Product Range before retrying.',
  access_blocked:'ActiveHub refused the request or is limiting access. Wait before retrying Start.',
  fetch_failed:'ActiveHub could not be reached. Retry Start when the connection is available.',
  already_running:'Another ActiveHub collector is using this checkpoint. Wait for it to finish before retrying.',
  categories_unavailable:'ActiveHub categories could not be read. Check the Product Range page before retrying.',
  pricing_context_changed:'The ActiveHub store selection changed. Start a new reviewed job for the intended store.',
  account_scope_required:'ActiveHub is missing its account label. Open Account details and set the label for this supplier login; use the saved job’s label when resuming.',
};
export function createActivehubRuntime({environment=process.env,directory=activehubDirectory,files=fs,run=execute,now=Date.now,accounts=supplierAccounts}={}) {
  let cached,preparing;
  const exists=async file=>files.access(file).then(()=>true,()=>false);
  const node=()=>environment.COSTCUTTER_NODE||process.execPath;
  const remember=value=>{cached={until:now()+30000,value};return value;};
  const settings=()=>accounts.load('COSTCUTTER',{environment,directory,files});
  const command=async(args,options={})=>run(node(),args,{cwd:directory,env:await settings(),timeout:15000,maxBuffer:1024*1024,...options});
  async function inspect() {
    let config;
    try { config=await settings(); }
    catch { return result(false,'CONFIGURATION_UNREADABLE','ActiveHub account settings cannot be read. Ask the server administrator to check the scraper configuration and private account-storage permissions.'); }
    if(!config.COSTCUTTER_ACCOUNT_SCOPE)return result(false,'ACCOUNT_SCOPE_REQUIRED',messages.account_scope_required);
    if(!await exists(path.join(directory,'.private/costcutter-session.json'))&&!(config.COSTCUTTER_USERNAME&&config.COSTCUTTER_PASSWORD))return result(false,'LOGIN_CONFIGURATION_REQUIRED',messages.login_required);
    try {
      const {stdout}=await command(['-e',"require('./.tools/costcutter-browser/node_modules/playwright');console.log(JSON.stringify({browser:require('node:fs').existsSync(process.env.COSTCUTTER_BROWSER_PATH||'/usr/bin/chromium')}))"]);
      if(!JSON.parse(stdout.trim()).browser)return result(false,'BROWSER_MISSING','Install Chromium in the ActiveHub worker environment, then retry Start.');
      return result(true,'RUNTIME_READY','Start verifies ActiveHub login and discovers its product categories without a barcode list.');
    }catch{return result(false,'DEPENDENCIES_MISSING','The ActiveHub browser dependencies need repair on the worker.');}
  }
  async function prepare() {
    const ready=await inspect();if(!ready.available)return remember(ready);
    let temporary;
    try {
      const privateRoot=path.join(directory,'.private');
      await files.mkdir(privateRoot,{recursive:true,mode:0o700});
      temporary=await files.mkdtemp(path.join(privateRoot,'catalogue-session-check-'));
      let executionError;
      try {await command([path.join(directory,'scripts/costcutter_catalogue.cjs'),'--check-session','--output-dir',temporary],{timeout:90000,killSignal:'SIGINT'});}
      catch(error){executionError=error;}
      let report;
      try{report=JSON.parse(await files.readFile(path.join(temporary,'catalogue.checkpoint.json'),'utf8'));}catch{}
      if(!executionError&&report?.status==='ready'&&report?.stop_reason==='session_verified')return remember(result(true,'SESSION_READY','ActiveHub login, invoice prices and product categories are verified.'));
      const code=report?.stop_reason;
      return remember(result(false,code||'SESSION_CHECK_FAILED',messages[code]||'ActiveHub session could not be verified. Check its browser environment and retry Start.'));
    }catch{return remember(result(false,'SESSION_CHECK_FAILED','ActiveHub session could not be verified. Check its private worker directory and retry Start.'));}
    finally{if(temporary)await files.rm(temporary,{recursive:true,force:true}).catch(()=>{});}
  }
  return {
    node,
    check:async({fresh=false}={})=>!fresh&&cached?.until>now()?cached.value:remember(await inspect()),
    prepare:()=>{if(!preparing)preparing=prepare().finally(()=>{preparing=null;});return preparing;},
  };
}
const runtime=createActivehubRuntime();
export const activehubNode=()=>runtime.node();
export const checkActivehubRuntime=options=>runtime.check(options);
export const prepareActivehubRuntime=()=>runtime.prepare();
