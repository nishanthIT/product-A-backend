// Supervises a supplier process. Loss of the worker IPC channel requests a
// graceful checkpoint/exit, so a killed worker does not leave an orphan scraper.
import { spawn } from 'node:child_process';
let child, stopping=false, timer;
function stop() {
  if (stopping && child?.pid) return; stopping=true;
  if (!child?.pid) return process.exit(0);
  try { process.kill(-child.pid,'SIGINT'); } catch {}
  timer=setTimeout(()=>{try {process.kill(-child.pid,'SIGKILL');} catch {}},20000);
  timer.unref();
}
process.once('message',spec=>{
  child=spawn(spec.command,spec.args,{cwd:spec.cwd,env:{...process.env,...spec.env},detached:true,stdio:'ignore'});
  child.once('error',()=>{process.send?.({type:'exit',code:127});process.exit(127);});
  child.once('exit',(code,signal)=>{clearTimeout(timer);if(process.connected)process.send({type:'exit',code,signal});process.exit(code??1);});
  if(stopping) {stopping=false;stop();}
});
process.on('disconnect',stop);
process.on('SIGTERM',stop);
process.on('SIGINT',stop);
process.on('message',message=>{if(message.type==='stop')stop();});
