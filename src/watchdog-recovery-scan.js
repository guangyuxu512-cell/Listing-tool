import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {unattributedLegacyRisk} from './legacy-identity.js';
import {restoreResumePlan} from './resume-plan.js';
import {retryAt} from './item-retry.js';
import {CARRIER_CATALOG_FILE,isCarrierCatalog} from './carrier-catalog.js';
import {feedbackFolder} from './listing-feedback.js';
import {validListingProductId} from './listing-identifiers.js';

const profile = /^[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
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

// This exception applies only to a fenced replacement. It never acknowledges
// a receipt, releases a lease or changes the normal restart decision.
function historicalRow(job,row) {
  return job.status==='finished' && !!job.id && digest.test(job.accountKey) &&
    (!row.accountKey || row.accountKey===job.accountKey) && row.status==='uncertain' &&
    row.attempted===true && !!row.productId && !!row.shopId && !!row.carrier?.co && !!row.carrier.spu &&
    !job.receiptScope && !row.receipt && !row.carrierReleasePending &&
    (!row.carrierLeaseId || (!!row.progressId && (job.workerShops?.map(String).includes(String(row.shopId)) || !!job.parentJobId)));
}

export function unresolvedJob(job,review=null) {
  if (!job || typeof job !== 'object' || !Array.isArray(job.tasks) ||
      typeof job.status !== 'string') return true;
  if (job.pendingTasks !== undefined && !Array.isArray(job.pendingTasks)) return true;
  if (['running','waiting'].includes(job.status)) return true;
  if (!['finished','stopped','error'].includes(job.status)) return true;
  const rows = [...job.tasks,...(Array.isArray(job.pendingTasks) ? job.pendingTasks : [])];
  if(review && (unattributedLegacyRisk(job) || !job.id || !digest.test(job.accountKey) ||
      rows.some(row=>['preparing','checking','queued'].includes(row.status))))return true;
  // Jobs created with receipt reporting must have staged every terminal row.
  // A legacy job without a scope never promised this additional receipt.
  if(job.receiptScope && job.tasks.some(row=>row &&
      (['success','failed','uncertain'].includes(row.status) ||
       (row.status==='deferred'&&['finished','stopped'].includes(job.status))) &&
      (!row.receipt || (row.status==='uncertain'||row.status==='deferred' ?
        row.receipt.staged!==1 && row.receipt.staged!==2 : row.receipt.staged!==2))))return true;
  if (rows.some(row => {
    if(review && historicalRow(job,row)){review.found=true;return false;}
    return !row || typeof row.status!=='string' ||
      !['success','failed','deferred','queued','preparing','checking',...pendingRow].includes(row.status) ||
      pendingRow.has(row.status) ||
      !!row.carrierLeaseId || !!row.carrierReleasePending ||
      (row.status==='deferred' && (row.receiptProblemCode==='existing_listing_pending' || !!row.blockedCarrier)) ||
      (row.receipt!=null && (typeof row.receipt!=='object' || Array.isArray(row.receipt) ||
        (row.receipt.staged!==2 && !(row.status==='deferred' && row.receipt.staged===1 &&
          row.receipt.scope && row.receipt.data))));
  })) return true;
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

// runRound reuses one file per shop. The child contains the final round,
// while the parent keeps the complete original route and all prior results.
function confirmedRetrySubset(job,worker,shop,rows,seen){
  if(job.status!=='finished'||worker.status!=='finished'||!seen.size||
    worker.remoteTaskId!==job.remoteTaskId||worker.saleType!==job.saleType||
    !isDeepStrictEqual(worker.receiptScope,job.receiptScope))return false;
  const profileId=job.resumePlan?.profileId;
  if(!profile.test(profileId)||!restoreResumePlan(job,profileId))return false;
  const targets=job.resumePlan.targets.filter(t=>String(t.shopId)===shop);
  if(targets.length!==1||targets[0].productIds.length!==rows.size)return false;
  const versions=targets[0].expectedVersions;
  let retried=Number.isSafeInteger(job.retryCount)&&job.retryCount>0;
  for(const row of worker.tasks){
    if(!isDeepStrictEqual(row,rows.get(String(row.productId))))return false;
    if(row.lastRetry){retryAt({...row,itemRetry:row.lastRetry});retried=true;}
  }
  if(!retried)return false;
  for(const [id,row] of rows){
    if(versions&&versions[id]!==row.productVersion)return false;
    if(seen.has(id))continue;
    if(!validListingProductId(id)||!digest.test(row.productVersion)||row.itemRetry)return false;
    if(row.attempted===true&&row.progressId&&row.carrier?.co&&row.carrier.spu){
      if(row.status==='success'&&row.result)continue;
      if(row.status==='failed'&&row.message)continue;
    }else if(row.status==='failed'&&!row.attempted&&!row.progressId&&!row.receiptSubmittedAt&&
      !row.carrier&&row.message&&Array.isArray(row.issueDetails)&&row.issueDetails.some(x=>x?.kind&&x.code))continue;
    return false;
  }
  return true;
}

// Only inspect the child journals for the current parent job. Older completed
// worker directories are historical and cannot be used to overwrite it.
function unresolvedCurrentWorkers(io,directory,job,owner,review) {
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
    if(!worker||worker.parentJobId!==job.id||worker.accountKey!==owner||unresolvedJob(worker,review))return true;
    if(review && !isDeepStrictEqual(worker.pendingTasks||[],job.pendingTasks||[]))return true;
    const parentRows=new Map(job.tasks.filter(row=>String(row.shopId)===child.name)
      .map(row=>[String(row.productId),row]));
    const seen=new Set();
    for(const row of worker.tasks){
      const id=String(row.productId||''),parent=parentRows.get(id);
      if(String(row.shopId)!==child.name||!id||seen.has(id)||!parent||parent.status!==row.status)return true;
      if(review && row.status==='uncertain' && !isDeepStrictEqual(parent,row))return true;
      seen.add(id);
    }
    if(review && seen.size!==parentRows.size && !confirmedRetrySubset(job,worker,child.name,parentRows,seen))return true;
  }
  return false;
}

// Reading stock before the first listing writes a catalog, without creating a
// publisher journal. Recognize only the bound catalog and its empty outbox.
function beforeFirstListing(io,dir,key,states){
  const owners=states.filter(s=>s.remote?.accountKey===key);
  if(owners.length!==1)return false;
  const state=owners[0],{vendor,remote}=state,id=vendor.profileId,root=states[0];
  if(!profile.test(id)||!vendor.secret||!vendor.revision||remote.profileId!==id||
    !profile.test(remote.workerId)||!remote.workerToken||!state.cloud.base)return false;
  const tab=state===root?'primary':id;
  if(root.tabLayout?.tabs?.filter(t=>t.id===tab).length!==1)return false;
  const logins=root.autoLogin||{};
  if(logins[id]&&logins[id].accountKey!==key||
    Object.entries(logins).some(([other,row])=>other!==id&&row.accountKey===key))return false;
  for(const s of states){
    for(const tasks of [s.localStoreTasks,s.remoteTaskViews]){
      if(tasks===undefined)continue;
      if(!tasks||typeof tasks!=='object'||Array.isArray(tasks)||Object.values(tasks).some(task=>
        s===state||!task||task.accountKey===key||task.profileId===id))return false;
    }
  }
  const outbox=feedbackFolder(state.cloud.base);
  const names=entries(io,dir).map(x=>x.name);
  if(names.some(n=>n!==CARRIER_CATALOG_FILE&&n!==outbox)||
    !isCarrierCatalog(read(io,path.join(dir,CARRIER_CATALOG_FILE)),key))return false;
  if(names.includes(outbox)){
    const files=entries(io,path.join(dir,outbox));
    if(files.length!==1||files[0].name!=='listing-feedback-outbox.json')return false;
  }
  // The shared outbox scan below still requires a readable, empty array.
  return true;
}

// A first form can be handed over without submitting it. This exception is
// only for the review update snapshot. The new process has to find and
// authenticate the same browser, document and account again before use.
const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const pageId=/^[\da-f]{32}$/i;
const endpoint='/devtools/browser/';
function initialForm(id,x,states){
  if(!profile.test(id)||!digest.test(x.accountKey)||x.enabled!==true||!x.secret||
    x.submitted!==false||x.loginSubmissionVersion||x.loginRejected||x.challengeAttempted||
    x.challengeKey||x.challengeOutcome||x.loginReopened||x.unconfirmedRetryUsed||
    x.tabId||x.owned||x.bitClosingV1||x.bitOpenNonce||x.bitOpenStarted||x.loginWaitV1||
    x.pendingLoginVerification!==true||!uuid.test(x.pendingLoginGeneration)||
    x.freshLoginIntentKind!=='initial'||!uuid.test(x.freshLoginNonce)||x.freshLoginCreateStarted!==true||
    x.freshLoginNavigationStarted!==true||x.freshLoginNavigationAck!==true||
    x.freshLoginErrorFrame||x.freshLoginErrorLoader||
    ![x.freshLoginTarget,x.freshLoginFrame,x.freshLoginLoader].every(v=>pageId.test(v))||
    !Number.isSafeInteger(x.freshLoginBrowserPid)||x.freshLoginBrowserPid<1||
    !x.freshLoginBrowser?.startsWith(endpoint)||!uuid.test(x.freshLoginBrowser.slice(endpoint.length)))return false;
  const root=states[0],matches=states.filter(s=>s.vendor?.profileId===id||s.remote?.accountKey===x.accountKey);
  const state=matches[0];
  return matches.length===1&&state.vendor?.profileId===id&&!!state.vendor.secret&&
    state.remote?.profileId===id&&state.remote.accountKey===x.accountKey&&
    root.tabLayout.tabs.filter(t=>t.id===(root===state?'primary':id)).length===1&&
    Object.values(root.autoLogin).filter(row=>row.accountKey===x.accountKey).length===1;
}

// Only live state and account journals count. Old update/backup directories are
// intentionally not traversed. An unreadable live record is never assumed safe.
export function hasUnresolvedWork(root, io = fs, {legacyOwner = '',review=null} = {}) {
  try {
    const rootInfo=io.lstatSync?.(root);
    if(rootInfo && (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()))return true;
    const interruptedState=dir=>entries(io,dir).some(x=>x.name==='publisher-state.json.tmp');
    const interruptedJob=dir=>entries(io,dir).some(x=>x.name.startsWith('publisher-job.json.'));
    if(interruptedState(root)||interruptedJob(root))return true;
    const rootState=read(io,path.join(root,'publisher-state.json'));
    const profiles=entries(io,path.join(root,'browser-profiles')).filter(x=>profile.test(x.name.toLowerCase()));
    const accountEntries=entries(io,path.join(root,'account-jobs')).filter(x=>digest.test(x.name));
    // A completely fresh profile may not have created a settings file yet.
    // Existing accounts or windows with a missing root state are ambiguous.
    if (!rootState && (profiles.length || accountEntries.length)) return true;
    if (rootState && unresolvedState(rootState)) return true;
    if(review){
      if(!rootState||!accountEntries.length||!rootState.bit||!rootState.cloud||!rootState.selected)return true;
      const tabs=rootState.tabLayout?.tabs||[];
      if(tabs.some(t=>t.id!=='primary'&&!profiles.some(x=>x.name===t.id)))return true;
      review.unbound=profiles.filter(item=>{
        const folder=path.join(root,'browser-profiles',item.name);
        return item.isDirectory() && !entries(io,folder).length && tabs.filter(t=>t.id===item.name).length===1;
      }).map(item=>item.name);
      // An unfinished add has a layout entry only. Any credential, task or
      // other reference rules it out. Never synthesize a missing account.
      if(review.references(JSON.stringify({...rootState,tabLayout:undefined})))return true;
    }
    const states=[rootState];
    for (const item of profiles) {
      if (!item.isDirectory()) return true;
      if(review?.unbound.includes(item.name))continue;
      const folder=path.join(root,'browser-profiles',item.name);
      if(interruptedState(folder))return true;
      const state=read(io,path.join(folder,'publisher-state.json'));
      if (!state || unresolvedState(state)) return true;
      if(review)states.push(state);
      if(review && (!state.bit||!state.cloud||!state.selected||state.vendor.profileId!==item.name))return true;
    }
    if(review)for(const [id,x] of Object.entries(rootState.autoLogin||{})){
      if(!x)return true;
      if((x.submitted||x.loginWaitV1||x.bitClosingV1||x.bitOpenNonce||x.freshLoginNonce||x.pendingLoginVerification)&&
        !initialForm(id,x,states))return true;
    }
    if (accountEntries.some(item=>!item.isDirectory())) return true;
    const accounts=accountEntries;
    if(review)review.withoutJournal=accounts.filter(item=>!entries(io,path.join(root,'account-jobs',item.name))
      .some(file=>file.name==='publisher-job.json')).map(item=>item.name);
    const accountJobs=new Map(accounts.map(item=>[item.name,read(io,path.join(root,'account-jobs',item.name,'publisher-job.json'))]));
    const legacy=read(io,path.join(root,'publisher-job.json'));
    if (legacy) {
      if (!Array.isArray(legacy.tasks) || (legacy.pendingTasks!==undefined && !Array.isArray(legacy.pendingTasks))) return true;
      if(unattributedLegacyRisk(legacy))return true;
      const owner=legacy.accountKey||'';
      const view=completedMigration(legacy,accountJobs.get(owner),owner)?{...legacy,status:'finished'}:legacy;
      if (unresolvedJob(view) || (review && unresolvedCurrentWorkers(io,root,view,owner,review))) return true;
    }
    for (const item of accounts) {
      const dir=path.join(root,'account-jobs',item.name);
      if(interruptedJob(dir))return true;
      const job=accountJobs.get(item.name);
      if(review&&!job&&!beforeFirstListing(io,dir,item.name,states))return true;
      if (job && ((job.accountKey && job.accountKey!==item.name) || unresolvedJob(job,review) ||
        unresolvedCurrentWorkers(io,dir,job,item.name,review))) return true;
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
        if(review && !remote)return true;
        if (remote && ((remote.accountKey && remote.accountKey!==item.name) || unresolvedJob(remote,review) ||
          unresolvedCurrentWorkers(io,remoteDir,remote,item.name,review))) return true;
      }
    }
    return false;
  } catch { return true; }
}

// Compare the exact live evidence again at commit. Only a digest stays in
// memory; no business or credential data is included in a watchdog message.
export function reviewEvidence(root) {
  const hash=createHash('sha256');
  const review={found:false,unbound:[],withoutJournal:[],references:text=>review.unbound.some(id=>text.includes(id))};
  const io={lstatSync:fs.lstatSync,readdirSync:fs.readdirSync,readFileSync(file,encoding){
    const value=fs.readFileSync(file,encoding);
    if(path.basename(file)==='publisher-job.json'&&review.withoutJournal.some(key=>value.includes(key)))
      throw new Error('其他任务记录引用了缺少主日志的账号');
    if(review.references(value))throw new Error('未连接窗口仍有关联记录');
    hash.update(path.relative(root,file)).update('\0').update(value).update('\0');
    return value;
  }};
  return !hasUnresolvedWork(root,io,{review}) && review.found ? hash.digest('hex') : null;
}
