import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { supplierAccounts, supplierDirectory } from './accountConfig.js';
const root=supplierDirectory('BESTWAY');
const execute=promisify(execFile);
const result=(available,code,prerequisite)=>({available,code,prerequisite});
const messages={
  login_required:'Bestway did not accept or complete sign-in. Check the Bestway email and password in Account details. If they are correct, complete any verification or consent in the worker browser.',
  blocked:'Bestway refused this request or is limiting access. Wait before retrying Start.',
  fetch_failed:'Bestway could not be reached. Retry Start when the connection is available.',
  already_running:'Another Bestway scraper is using the saved login. Wait for it to finish before retrying Start.',
  pricing_context_changed:'Bestway depot or fulfilment changed. Verify the account selection before retrying.',
};

export function createBestwayRuntime({environment=process.env,directory=root,files=fs,run=execute,now=Date.now,accounts=supplierAccounts}={}) {
  let cached,preparing;
  const exists=async file=>files.access(file).then(()=>true,()=>false);
  const python=async()=>environment.BESTWAY_PYTHON||path.join(directory,await exists(path.join(directory,'.venv/bin/python313'))?'.venv/bin/python313':'.venv/bin/python');
  const remember=value=>{cached={until:now()+30000,value};return value;};
  const config=()=>accounts.load('BESTWAY',{environment,directory,files});
  const command=async(file,args,options={})=>run(file,args,{cwd:directory,env:await config(),timeout:15000,maxBuffer:1024*1024,...options});
  async function inspect() {
    let settings;
    try { settings=await config(); }
    catch { return result(false,'CONFIGURATION_UNREADABLE','Bestway account settings cannot be read. Ask the server administrator to check the scraper configuration and private account-storage permissions.'); }
    if(!settings.BESTWAY_ACCOUNT_SCOPE?.trim())return result(false,'ACCOUNT_SCOPE_REQUIRED','Bestway is missing its account label. Open Account details and set the label for this supplier login; use the saved job’s label when resuming.');
    try {
      const {stdout}=await command(await python(),['-c',`import json,os
from pathlib import Path
import bs4,crawl4ai
from dotenv import load_dotenv
from playwright.sync_api import sync_playwright
load_dotenv('.env',override=False)
with sync_playwright() as p:
 print(json.dumps({'browser':Path(p.chromium.executable_path).is_file(),'credentials':bool(os.getenv('BESTWAY_EMAIL') and os.getenv('BESTWAY_PASSWORD'))}))`]);
      const config=JSON.parse(stdout.trim());
      if(!config.browser)return result(false,'BROWSER_MISSING','Install Chromium in the existing Bestway scraper environment, then retry Start.');
      if(!(settings.BESTWAY_EMAIL&&settings.BESTWAY_PASSWORD)&&!config.credentials&&!await exists(path.join(directory,'.bestway_private/session.json')))return result(false,'LOGIN_CONFIGURATION_REQUIRED','Bestway has no saved login. Enter your Bestway email address and password in Account details, then save and retry.');
      return result(true,'RUNTIME_READY','Start verifies Bestway login and account prices before collecting products.');
    }catch{return result(false,'DEPENDENCIES_MISSING','The Bestway Python or browser dependencies need repair on the worker.');}
  }
  async function prepare() {
    const ready=await inspect();if(!ready.available)return remember(ready);
    // The existing scraper owns authentication and its file lock. Polling never
    // launches a browser; only an explicit Start/Resume checks the live login.
    const privateRoot=path.join(directory,'.bestway_private');
    let temporary;
    try {
      await files.mkdir(privateRoot,{recursive:true,mode:0o700});
      temporary=await files.mkdtemp(path.join(privateRoot,'session-check-'));
      const output=path.join(temporary,'result.json');
      let executionError;
      try {await command(await python(),['-u',path.join(directory,'bestway_scraper.py'),'--check-session','--timeout','20','--output',output],{timeout:90000,killSignal:'SIGINT'});}
      catch(error){executionError=error;}
      let report;
      try{report=JSON.parse(await files.readFile(path.join(temporary,'result.checkpoint.json'),'utf8'));}catch{}
      if(!executionError&&report?.status==='ready'&&report?.stop_reason==='session_verified')return remember(result(true,'SESSION_READY','Bestway login and account prices are verified.'));
      const code=report?.stop_reason;
      // No raw process output reaches the dashboard: it may contain OAuth URLs.
      return remember(result(false,code||'SESSION_CHECK_FAILED',messages[code]||'Bestway session could not be verified. Check its browser environment and retry Start.'));
    }catch{return remember(result(false,'SESSION_CHECK_FAILED','Bestway session could not be verified. Check its private worker directory and retry Start.'));}
    finally{if(temporary)await files.rm(temporary,{recursive:true,force:true}).catch(()=>{});}
  }
  return {
    python,
    check:async({fresh=false}={})=>!fresh&&cached?.until>now()?cached.value:remember(await inspect()),
    prepare:()=>{if(!preparing)preparing=prepare().finally(()=>{preparing=null;});return preparing;},
  };
}
const runtime=createBestwayRuntime();
export const bestwayPython=()=>runtime.python();
export const checkBestwayRuntime=options=>runtime.check(options);
export const prepareBestwayRuntime=()=>runtime.prepare();
