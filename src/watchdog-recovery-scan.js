import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {unattributedLegacyRisk} from './legacy-identity.js';

const profile = /^[a-f0-9]{32}$/;
const account = /^[a-f0-9]{64}$/;
// A rejected/conflicting receipt is still evidence requiring review, not an
// acknowledged delivery. Atomic-write remnants are conservative as well.
const receipt = /^[a-f0-9]{64}-[12]\.json(?:\..+)?$/;
const feedback = /^feedback-[a-f0-9]{16}$/;
const activeLocal = new Set(['queued','starting','running','recovering','stopping','attention']);
const terminalLocal = new Set(['finished','stopped','error']);
const pendingRow = new Set(['upserting','submitting','watching','uncertain']);

function entries(io, directory) {
  try {
    const stat=io.lstatSync?.(directory);
    if(stat && (!stat.isDirectory() || stat.isSymbolicLink()))throw new Error('目录状态无法确认');
    return io.readdirSync(directory,{withFileTypes:true});
  }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
}
function read(io, file) {
  try {
    const stat=io.lstatSync?.(file);
    if(stat && (!stat.isFile() || stat.isSymbolicLink()))throw new Error('文件状态无法确认');
    return JSON.parse(io.readFileSync(file,'utf8'));
  }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

export function unresolvedState(state) {
  if (!state || typeof state !== 'object' || state.version !== 1 || !state.vendor ||
      typeof state.vendor !== 'object' || Array.isArray(state.vendor)) return true;
  if (state.remote!=null && (typeof state.remote!=='object' || Array.isArray(state.remote))) return true;
  const remote = state.remote || {};
  // The old single-task field is either null/absent or an active lease. Even
  // an empty or malformed object cannot prove that no task was claimed.
  if (remote.active!=null) return true;
  if (remote.activeTasks!=null && (typeof remote.activeTasks !== 'object' || Array.isArray(remote.activeTasks) ||
      Object.keys(remote.activeTasks).length)) return true;
  const tasks = state.localStoreTasks ?? {};
  if (typeof tasks !== 'object' || Array.isArray(tasks)) return true;
  return Object.values(tasks).some(task => {
    if (!task || typeof task.status !== 'string' || activeLocal.has(task.status) || !terminalLocal.has(task.status)) return true;
    const uncertain=task.counts?.uncertain;
    return uncertain!==undefined && (!Number.isSafeInteger(uncertain) || uncertain<0 || uncertain>0);
  });
}

export function unresolvedJob(job) {
  if (!job || typeof job !== 'object' || !Array.isArray(job.tasks) ||
      typeof job.status !== 'string') return true;
  if (job.pendingTasks !== undefined && !Array.isArray(job.pendingTasks)) return true;
  if (['running','waiting'].includes(job.status)) return true;
  if (!['finished','stopped','error'].includes(job.status)) return true;
  const rows = [...job.tasks,...(Array.isArray(job.pendingTasks) ? job.pendingTasks : [])];
  // Jobs created with receipt reporting must have staged every terminal row.
  // A legacy job without a scope never promised this additional receipt.
  if(job.receiptScope && job.tasks.some(row=>row &&
      (['success','failed','uncertain'].includes(row.status) ||
       (row.status==='deferred'&&['finished','stopped'].includes(job.status))) &&
      (!row.receipt || (row.status==='uncertain'||row.status==='deferred' ?
        row.receipt.staged!==1 && row.receipt.staged!==2 : row.receipt.staged!==2))))return true;
  if (rows.some(row => !row || typeof row.status!=='string' ||
      !['success','failed','deferred','queued','preparing','checking',...pendingRow].includes(row.status) ||
      pendingRow.has(row.status) ||
      !!row.carrierLeaseId || !!row.carrierReleasePending ||
      (row.status==='deferred' && (row.receiptProblemCode==='existing_listing_pending' || !!row.blockedCarrier)) ||
      (row.receipt!=null && (typeof row.receipt!=='object' || Array.isArray(row.receipt) ||
        (row.receipt.staged!==2 && !(row.status==='deferred' && row.receipt.staged===1 &&
          row.receipt.scope && row.receipt.data)))))) return true;
  return !!job.autoResume && rows.some(row => row.status === 'queued');
}

// A migrated journal may supersede an old *job status* only when every old
// product is already terminal and the same task is present, unchanged, in
// the same account's completed journal. It never erases old pending rows.
function completedMigration(legacy,current,owner) {
  if(typeof legacy.id!=='string'||!legacy.id||current?.id!==legacy.id||current?.accountKey!==owner||
    !['finished','stopped','error'].includes(current.status)||!Array.isArray(current.tasks)||
    !legacy.tasks.length||legacy.tasks.length!==current.tasks.length)return false;
  const jobScope=job=>({saleType:job.saleType??null,receiptScope:job.receiptScope??null,
    remoteTaskId:job.remoteTaskId??null,parentJobId:job.parentJobId??null});
  if(!isDeepStrictEqual(jobScope(legacy),jobScope(current)))return false;
  if(unresolvedJob({...legacy,status:'finished',autoResume:false,pendingTasks:[]}) ||
    unresolvedJob({...current,pendingTasks:[]}))return false;
  const key=row=>{
    if(!row||!['success','failed'].includes(row.status)||(row.accountKey&&row.accountKey!==owner)||
      !String(row.shopId||'')||!String(row.productId||''))return '';
    return JSON.stringify([String(row.shopId),String(row.productId)]);
  };
  const present=new Map();
  for(const row of current.tasks){const id=key(row);if(!id||present.has(id))return false;present.set(id,row);}
  const evidence=row=>({status:row.status,attempted:row.attempted??null,progressId:String(row.progressId||''),
    groupId:String(row.groupId||''),productVersion:String(row.productVersion||''),message:String(row.message||''),
    result:row.result??null,carrier:row.carrier??null,receipt:row.receipt??null,
    receiptSubmittedAt:row.receiptSubmittedAt??null,receiptProblemCode:row.receiptProblemCode??null,
    receiptSku:row.receiptSku??null,issueDetails:row.issueDetails??null});
  const seen=new Set();
  for(const row of legacy.tasks){
    const id=key(row),match=present.get(id);
    if(!id||seen.has(id)||!match||!isDeepStrictEqual(evidence(row),evidence(match)))return false;
    seen.add(id);
  }
  return true;
}

// Only inspect the child journals for the current parent job. Older completed
// worker directories are historical and cannot be used to overwrite it.
function unresolvedCurrentWorkers(io,directory,job,owner) {
  if(job?.workerShops===undefined)return false;
  if(!Array.isArray(job.workerShops)||!job.workerShops.length||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(String(job.id||'')))return true;
  const shops=job.workerShops.map(String);
  if(new Set(shops).size!==shops.length||shops.some(id=>!/^[1-9]\d{0,31}$/.test(id)))return true;
  const root=path.join(directory,'store-workers',job.id),children=entries(io,root);
  const present=new Set(children.map(item=>item.name));
  if(shops.some(shop=>!present.has(shop)&&job.tasks.some(row=>String(row.shopId)===shop&&
    (row.attempted===true||row.status!=='queued'))))return true;
  for(const child of children){
    if(!child.isDirectory()||!shops.includes(child.name))return true;
    const folder=path.join(root,child.name);
    if(entries(io,folder).some(item=>item.name.startsWith('publisher-job.json.')))return true;
    const worker=read(io,path.join(folder,'publisher-job.json'));
    if(!worker||worker.parentJobId!==job.id||worker.accountKey!==owner||unresolvedJob(worker))return true;
    const parentRows=new Map(job.tasks.filter(row=>String(row.shopId)===child.name)
      .map(row=>[String(row.productId),row]));
    const seen=new Set();
    for(const row of worker.tasks){
      const id=String(row.productId||''),parent=parentRows.get(id);
      if(String(row.shopId)!==child.name||!id||seen.has(id)||!parent||parent.status!==row.status)return true;
      seen.add(id);
    }
  }
  return false;
}

// Only live state and account journals count. Old update/backup directories are
// intentionally not traversed. An unreadable live record is never assumed safe.
export function hasUnresolvedWork(root, io = fs, {legacyOwner = ''} = {}) {
  try {
    const rootInfo=io.lstatSync?.(root);
    if(rootInfo && (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()))return true;
    const interruptedState=dir=>entries(io,dir).some(x=>x.name==='publisher-state.json.tmp');
    const interruptedJob=dir=>entries(io,dir).some(x=>x.name.startsWith('publisher-job.json.'));
    if(interruptedState(root)||interruptedJob(root))return true;
    const rootState=read(io,path.join(root,'publisher-state.json'));
    const profiles=entries(io,path.join(root,'browser-profiles')).filter(x=>profile.test(x.name.toLowerCase()));
    const accountEntries=entries(io,path.join(root,'account-jobs')).filter(x=>account.test(x.name));
    // A completely fresh profile may not have created a settings file yet.
    // Existing accounts or windows with a missing root state are ambiguous.
    if (!rootState && (profiles.length || accountEntries.length)) return true;
    if (rootState && unresolvedState(rootState)) return true;
    for (const item of profiles) {
      if (!item.isDirectory()) return true;
      const folder=path.join(root,'browser-profiles',item.name);
      if(interruptedState(folder))return true;
      const state=read(io,path.join(folder,'publisher-state.json'));
      if (!state || unresolvedState(state)) return true;
    }
    if (accountEntries.some(item=>!item.isDirectory())) return true;
    const accounts=accountEntries;
    const accountJobs=new Map(accounts.map(item=>[item.name,read(io,path.join(root,'account-jobs',item.name,'publisher-job.json'))]));
    const legacy=read(io,path.join(root,'publisher-job.json'));
    if (legacy) {
      if (!Array.isArray(legacy.tasks) || (legacy.pendingTasks!==undefined && !Array.isArray(legacy.pendingTasks))) return true;
      if(unattributedLegacyRisk(legacy))return true;
      const owner=legacy.accountKey||'';
      const view=completedMigration(legacy,accountJobs.get(owner),owner)?{...legacy,status:'finished'}:legacy;
      if (unresolvedJob(view)) return true;
    }
    for (const item of accounts) {
      const dir=path.join(root,'account-jobs',item.name);
      if(interruptedJob(dir))return true;
      const job=accountJobs.get(item.name);
      if (job && ((job.accountKey && job.accountKey!==item.name) || unresolvedJob(job) ||
        unresolvedCurrentWorkers(io,dir,job,item.name))) return true;
      if (entries(io,path.join(dir,'listing-receipts')).some(x=>receipt.test(x.name))) return true;
      const accountFiles=entries(io,dir);
      // Even an empty review folder can be a crash between mkdir and durable
      // staging. Only an explicit audit may resolve it.
      if(accountFiles.some(x=>x.name==='feedback-review'))return true;
      for (const outboxDir of accountFiles.filter(x=>feedback.test(x.name))) {
        if (!outboxDir.isDirectory()) return true;
        const folder=path.join(dir,outboxDir.name);
        if (entries(io,folder).some(x=>x.name==='listing-feedback-outbox.json.tmp')) return true;
        const reports=read(io,path.join(folder,'listing-feedback-outbox.json'));
        if (!Array.isArray(reports) || reports.length) return true;
      }
      for (const child of entries(io,path.join(dir,'remote-jobs'))) {
        if (!profile.test(child.name)) continue;
        if (!child.isDirectory()) return true;
        const remoteDir=path.join(dir,'remote-jobs',child.name);
        if(interruptedJob(remoteDir))return true;
        const remote=read(io,path.join(remoteDir,'publisher-job.json'));
        if (remote && ((remote.accountKey && remote.accountKey!==item.name) || unresolvedJob(remote) ||
          unresolvedCurrentWorkers(io,remoteDir,remote,item.name))) return true;
      }
    }
    return false;
  } catch { return true; }
}
