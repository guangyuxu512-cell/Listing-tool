import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import writeFileAtomic from 'write-file-atomic';

const sha256 = /^[a-f0-9]{64}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function executableHash(file) {
  const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);
  const descriptor=fs.openSync(file,'r');
  try {
    const before=fs.fstatSync(descriptor);let count;
    while((count=fs.readSync(descriptor,buffer,0,buffer.length,null))>0)hash.update(buffer.subarray(0,count));
    const after=fs.fstatSync(descriptor);
    if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)
      throw new Error('发行文件在校验期间发生变化');
    return hash.digest('hex');
  } finally {fs.closeSync(descriptor);}
}

// The portable Electron application has executable code beside the EXE. A
// deterministic tree digest detects changes to any of those shipped files.
export function appTreeHash(root) {
  const top=fs.lstatSync(root);
  if(!top.isDirectory()||top.isSymbolicLink())throw new Error('发行目录无效');
  const files=[];
  function visit(folder,relative='') {
    for(const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      if(/[\x00-\x1f\x7f]/.test(entry.name))throw new Error('发行目录名称无效');
      const rel=relative?relative+'/'+entry.name:entry.name, file=path.join(folder,entry.name);
      const stat=fs.lstatSync(file);
      if(stat.isSymbolicLink())throw new Error('发行目录包含链接');
      if(stat.isDirectory())visit(file,rel);
      else if(stat.isFile())files.push({rel,file});
      else throw new Error('发行目录包含非常规文件');
    }
  }
  visit(root);
  files.sort((a,b)=>Buffer.compare(Buffer.from(a.rel,'utf8'),Buffer.from(b.rel,'utf8')));
  const hash=createHash('sha256');
  for(const {rel,file} of files){
    hash.update(Buffer.from(rel,'utf8'));hash.update(Buffer.from([0]));
    hash.update(executableHash(file),'utf8');hash.update('\n');
  }
  return hash.digest('hex');
}

export function matchesCheckpoint(value, uncertain=false) {
  return value?.version === 1 && Number.isSafeInteger(value.processId) && value.processId > 0 &&
    Number.isFinite(value.processStartedAt) && value.processStartedAt > 0 &&
    typeof value.executablePath === 'string' && path.isAbsolute(value.executablePath) &&
    typeof value.appVersion === 'string' && versionPattern.test(value.appVersion) &&
    typeof value.executableSha256 === 'string' && sha256.test(value.executableSha256) &&
    typeof value.appTreeSha256 === 'string' && sha256.test(value.appTreeSha256) &&
    value.activeCount === 0 && value.uncertain === uncertain;
}

// Durable process-wide busy evidence. It never restarts, stops or replays a
// task. A crash leaves the prior busy marker in place for the watchdog.
export class WatchdogActivity {
  constructor({directory, processId = process.pid, processStartedAt, executablePath = process.execPath,
    appVersion, executableSha256, appTreeSha256, initialUncertain = false, write = writeFileAtomic.sync,
    read = file => fs.readFileSync(file, 'utf8'), pendingWork = () => false}) {
    if (!Number.isSafeInteger(processId) || processId <= 0 || !Number.isFinite(processStartedAt) ||
        processStartedAt <= 0 || !path.isAbsolute(executablePath) || !versionPattern.test(appVersion || '') ||
        !sha256.test(executableSha256 || '') || !sha256.test(appTreeSha256 || '')) throw new Error('看门狗进程身份无法确认');
    this.file = path.join(directory, 'watchdog-activity.json');
    this.identity = {version:1, processId, processStartedAt, executablePath, appVersion, executableSha256, appTreeSha256};
    this.write = write; this.pendingWork = pendingWork; this.active = 0; this.uncertain = !!initialUncertain;
    this.cachedPending=true; this.needsScan=true;
    try { this.uncertain ||= !matchesCheckpoint(JSON.parse(read(this.file))); }
    catch (error) { if (error?.code !== 'ENOENT') this.uncertain = true; }
    this.persist();
  }

  persist() {
    if (!this.active && this.needsScan) {
      this.cachedPending=true;
      try { this.cachedPending=!!this.pendingWork(); } catch { /* unreadable evidence is not idle */ }
      this.needsScan=false;
    }
    const uncertain=this.uncertain||this.cachedPending;
    this.write(this.file, JSON.stringify({...this.identity, activeCount:this.active, uncertain}),
      {encoding:'utf8', mode:0o600, fsync:true});
    this.lastUncertain=uncertain;
  }

  refresh() {
    if (this.active) return;
    this.cachedPending=true;
    try { this.cachedPending=!!this.pendingWork(); } catch { /* retain conservative state */ }
    this.needsScan=false;
    if ((this.uncertain||this.cachedPending)!==this.lastUncertain) this.persist();
  }

  // Synchronous with begin(). No claim, login or new work can slip between
  // the last evidence scan and the normal workspace shutdown.
  prepareUpdate(reviewCheck) {
    if (this.active || this.updating || (this.uncertain && !reviewCheck)) return false;
    this.needsScan = true;
    this.persist();
    if (reviewCheck ? (!this.lastUncertain || !reviewCheck()) : this.lastUncertain) return false;
    this.updating = true;
    return true;
  }

  begin({probe=false} = {}) {
    if (this.updating) throw Object.assign(new Error('等待更新，暂不接收新任务'), {code:'WATCHDOG_UPDATING'});
    if (!probe) this.needsScan=true;
    ++this.active;
    try { if (this.active === 1) this.persist(); }
    catch (error) {
      --this.active;
      throw Object.assign(new Error('看门狗状态无法保存，任务未启动'), {code:'WATCHDOG_UNAVAILABLE', cause:error});
    }
    let finished = false;
    return (uncertain = false) => {
      if (finished) return;
      finished = true; --this.active; this.uncertain ||= uncertain;
      if (this.active === 0) {
        // A failed write leaves the last durable busy marker untouched.
        try { this.persist(); } catch { this.uncertain = true; }
      }
    };
  }
}
