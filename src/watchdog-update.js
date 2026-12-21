import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {matchesCheckpoint} from './watchdog-activity.js';
import {reviewEvidence} from './watchdog-recovery-scan.js';
import writeFileAtomic from 'write-file-atomic';

const nonce = /^[a-f0-9]{32}$/;
function read(file) {
  try {
    const stat = fs.lstatSync(file);
    const limit=path.basename(file)===reviewModeFile?1024*1024:4096;
    if (stat.isFile() && stat.size <= limit) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* no active handover */ }
  return null;
}

function save(directory, name, value) {
  const file=path.join(directory,name);
  writeFileAtomic.sync(file, JSON.stringify(value), {mode:0o600, fsync:true});
  if(!isDeepStrictEqual(read(file),value))throw new Error('更新交接记录未保存');
}

function snapshot(directory,executablePath,identity) {
  try{
    const file=path.join(directory,'watchdog-activity.json'),stat=fs.lstatSync(file);
    if(!stat.isFile() || stat.size>1024*1024)return null;
    const bytes=fs.readFileSync(file),previous=JSON.parse(bytes);
    if(!matchesCheckpoint(previous,true) || (executablePath && previous.executablePath!==executablePath) ||
      (identity && Object.keys(identity).some(key=>identity[key]!==previous[key])))return null;
    const evidence=reviewEvidence(directory);
    return evidence ? {activitySha256:createHash('sha256').update(bytes).digest('hex'),evidence} : null;
  }catch{return null;}
}

export function updateMode(args){
  const flags=args.filter(arg=>/^--watchdog-(?:check-update|review|update)(?:=|$)/.test(arg));
  if(!flags.length)return null;
  const check=flags.find(arg=>arg.startsWith('--watchdog-check-update='));
  const update=flags.find(arg=>arg.startsWith('--watchdog-update='));
  const review=flags.includes('--watchdog-review'),id=(check||update||'').split('=').slice(1).join('=');
  if(!nonce.test(id)||flags.length!==(review?2:1)||(check&&review))throw new Error('更新参数无效');
  return {id,check:!!check,review:review||!!check};
}

const reviewModeFile='watchdog-review-mode.json';
export function reviewModeRequired(directory){
  // The staging check precedes the directory swap. Its mere presence fences
  // normal launches even if a power loss prevented commit or mode persistence.
  for(const name of [reviewModeFile,'watchdog-update-check.json']){
    try{fs.lstatSync(path.join(directory,name));return true;}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return false;
}

function validMode(mode,appVersion){
  return mode?.version===1&&mode.appVersion===appVersion&&typeof mode.nonce==='string'&&nonce.test(mode.nonce)&&
    /^[a-f0-9]{64}$/.test(mode.activitySha256);
}
function cleanExit(closed,current){
  return !!current&&Array.isArray(closed?.bindings)&&closed.bindings.every(id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id))&&
    isDeepStrictEqual(closed.snapshot,current);
}

export function installedReviewMode(directory,appVersion){
  if(!reviewModeRequired(directory))return false;
  const mode=read(path.join(directory,reviewModeFile));
  if(!validMode(mode,appVersion))throw new Error('看门狗更新交接未完成');
  const {closed,...marker}=mode;
  const canResume=closed&&cleanExit(closed,snapshot(directory,process.execPath));
  // Consume a clean exit once. A crash on this run cannot reuse that exit.
  if(closed)save(directory,reviewModeFile,marker);
  return {nonce:marker.nonce,confirmed:new Set(canResume?closed.bindings:[]),
    ...(canResume&&closed.bindingNonce?{bindingNonce:closed.bindingNonce}:{})};
}

// Never modify the original window preferences, tasks, or the uncertain bit.
// A clean close remembers only the bindings that were explicitly enabled.
export function rememberReviewExit(directory,activity,mode,bindings){
  if(!mode||activity?.active!==0||!activity.identity||!bindings.length)return;
  if(activity.updating){
    const exit=read(path.join(directory,'watchdog-update-exit.json'));
    if(exit?.review!==true||exit.processId!==activity.identity.processId||exit.processStartedAt!==activity.identity.processStartedAt||
      !isDeepStrictEqual(exit,read(path.join(directory,'watchdog-update-request.json'))))return;
  }
  const marker=read(path.join(directory,reviewModeFile));
  if(marker?.nonce!==mode.nonce||marker.appVersion!==activity.identity.appVersion)return;
  const current=snapshot(directory,process.execPath,activity.identity);
  if(current)save(directory,reviewModeFile,{...marker,closed:{snapshot:current,bindings}});
}

export function requestUpdateExit({directory, activity, workspaces, close, now=Date.now}) {
  if (!activity?.identity || activity.updating) return false;
  const request = read(path.join(directory, 'watchdog-update-request.json'));
  const identity = activity.identity;
  if (request?.version !== 1 || typeof request.nonce !== 'string' || !nonce.test(request.nonce) || request.processId !== identity.processId ||
      request.processStartedAt !== identity.processStartedAt || request.executablePath !== identity.executablePath ||
      request.from !== identity.appVersion || !Number.isSafeInteger(request.expires) ||
      request.expires <= now() || request.expires > now()+60000 ||
      workspaces().some(w => w.busy || w.hasUnstagedFeedback)) return false;
  try {
    if(Object.hasOwn(request,'review') && request.review!==true)return false;
    const verify=()=>snapshot(directory,identity.executablePath,identity);
    const before=request.review&&verify();
    if(request.review&&!before)return false;
    if (!activity.prepareUpdate(request.review ? ()=>isDeepStrictEqual(before,verify()) : null)) return false;
    save(directory, 'watchdog-update-exit.json', request);
    close();
    return true;
  } catch {
    activity.updating = false;
    return false;
  }
}

// Before opening any workspace, prove the new process can load the installed
// runtime. Never run ordinary startup on timeout or a stale confirmation.
export async function waitForUpdateCommit({directory, appRoot, executablePath, appVersion,
  id, review=false,check=false,now=Date.now, sleep=ms=>new Promise(resolve=>setTimeout(resolve, ms))}) {
  if (typeof id !== 'string' || !nonce.test(id)) return false;
  const pkg = read(path.join(appRoot,'package.json'));
  if (pkg?.name !== 'jushuitan-douyin-publisher' || pkg.version !== appVersion ||
      pkg.siyuWatchdogUpdate !== 1 || pkg.main !== 'dist/main.cjs' ||
      fs.realpathSync.native(appRoot).toLowerCase() !==
      fs.realpathSync.native(path.join(path.dirname(executablePath),'resources','app')).toLowerCase()) return false;
  if(check && !review || review && pkg.siyuWatchdogReviewUpdate!==1)return false;
  const ready = {version:1,nonce:id,processId:process.pid,executablePath,appVersion};
  const before=review?snapshot(directory,check?null:executablePath):null;
  if(review){
    if(!before)return false;
    Object.assign(ready,{review:true,activitySha256:before.activitySha256});
    if(check){
      save(directory,'watchdog-update-check.json',ready);
      return true;
    }
  }else if(reviewModeRequired(directory))return false;
  save(directory,'watchdog-update-ready.json',ready);
  const end = now()+45000;
  while (now() < end) {
    const commit = read(path.join(directory,'watchdog-update-commit.json'));
    if (isDeepStrictEqual(commit,ready)){
      if(review){
        if(!isDeepStrictEqual(before,snapshot(directory,executablePath)))return false;
        const previous=read(path.join(directory,reviewModeFile));
        const priorVersion=read(path.join(directory,'watchdog-activity.json'))?.appVersion;
        const marker={version:1,nonce:id,appVersion,activitySha256:before.activitySha256};
        // Revalidate each old binding under its original nonce once. Subsequent exits use the new nonce.
        if(priorVersion&&validMode(previous,priorVersion)&&cleanExit(previous.closed,before))
          marker.closed={snapshot:before,bindings:previous.closed.bindings,bindingNonce:previous.nonce};
        save(directory,reviewModeFile,marker);
      }
      return true;
    }
    await sleep(200);
  }
  return false;
}
