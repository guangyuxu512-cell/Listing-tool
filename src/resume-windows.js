import fs from 'node:fs';
import path from 'node:path';
import {identity} from './live-fetch.js';

// Only reopen a profile whose own saved session and journal identify the same
// resumable job. A different profile sharing the account must not claim it.
export function resumableWindows({dataRoot,decrypt,primaryId=''}){
  const root=path.join(dataRoot,'browser-profiles');let names;
  try{names=fs.readdirSync(root,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return [];throw error;}
  const windows=[];
  for(const entry of names){
    const id=entry.name.toLowerCase();
    if(!entry.isDirectory()||!/^[a-f0-9]{32}$/.test(id)||id===String(primaryId).toLowerCase())continue;
    try{
      const state=JSON.parse(fs.readFileSync(path.join(root,entry.name,'publisher-state.json'),'utf8'));
      if(String(state.vendor?.profileId||'').toLowerCase()!==id||!state.vendor?.secret)continue;
      const auth=JSON.parse(decrypt(state.vendor.secret)),owner=identity(auth.token).key;
      const file=path.join(dataRoot,'account-jobs',owner,'publisher-job.json');
      let legacy=false;
      try{
        const job=JSON.parse(fs.readFileSync(file,'utf8'));
        legacy=job.accountKey===owner&&['running','waiting','stopped'].includes(job.status)&&
          job.stopReason?.kind!=='manual'&&job.autoResume&&[1,2].includes(job.resumePlan?.version)&&job.resumePlan?.profileId===id&&
          !!job.tasks?.some(task=>task.status==='queued');
      }catch(error){if(error.code!=='ENOENT')throw error;}
      const local=Object.values(state.localStoreTasks||{}).some(task=>task.profileId===id&&task.accountKey===owner&&
        ['queued','starting','running','recovering','stopping'].includes(task.status));
      if(!legacy&&!local)continue;
      windows.push({id,name:String(state.vendor.profileName||'比特窗口')});
    }catch{
      // An unreadable or incomplete profile is never automatically opened.
    }
  }
  return windows;
}

// A paired receiver must come back after an application restart even when it
// had no task in flight. Keep it in the background until the user opens it.
export function startupWindows(options){
  const windows=resumableWindows(options).map(profile=>({...profile,background:false}));
  const seen=new Set(windows.map(profile=>profile.id));
  const root=path.join(options.dataRoot,'browser-profiles');let names;
  try{names=fs.readdirSync(root,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return windows;throw error;}
  for(const entry of names){
    const id=entry.name.toLowerCase();
    if(!entry.isDirectory()||!/^[a-f0-9]{32}$/.test(id)||id===String(options.primaryId||'').toLowerCase()||seen.has(id))continue;
    try{
      const state=JSON.parse(fs.readFileSync(path.join(root,entry.name,'publisher-state.json'),'utf8'));
      const remote=state.remote;
      if(String(state.vendor?.profileId||'').toLowerCase()!==id||!state.vendor?.secret||remote?.enabled!==true||
        String(remote.profileId||'').toLowerCase()!==id||!remote.workerId||!remote.workerToken||!remote.accountKey)continue;
      windows.push({id,name:String(state.vendor.profileName||'比特窗口'),background:true});seen.add(id);
    }catch{
      // An unreadable profile is not treated as an enabled receiver.
    }
  }
  return windows;
}
