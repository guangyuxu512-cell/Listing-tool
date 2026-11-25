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
      const job=JSON.parse(fs.readFileSync(file,'utf8'));
      if(job.accountKey!==owner||!['running','waiting','stopped'].includes(job.status)||
        job.stopReason?.kind==='manual'||!job.autoResume||job.resumePlan?.version!==1||job.resumePlan?.profileId!==id||
        !job.tasks?.some(task=>task.status==='queued'))continue;
      windows.push({id,name:String(state.vendor.profileName||'比特窗口')});
    }catch{
      // An unreadable or incomplete profile is never automatically opened.
    }
  }
  return windows;
}
