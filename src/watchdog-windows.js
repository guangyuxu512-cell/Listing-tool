import {executionLog} from './execution-log.js';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';

const profilePattern = /^[a-f0-9]{32}$/;
const statuses = new Set(['valid', 'expired', 'needs_verification', 'unknown']);

// Only non-sensitive, process-local observations are handed to the watchdog.
// Previous process snapshots are deliberately not loaded as fresh evidence.
export class WatchdogWindows {
  constructor({directory, processId = process.pid, processStartedAt, executablePath = process.execPath,
    write = writeFileAtomic.sync, onStatusChange}) {
    if (!Number.isSafeInteger(processId) || processId <= 0 || !Number.isFinite(processStartedAt) ||
        processStartedAt <= 0 || !path.isAbsolute(executablePath)) throw new Error('进程身份无效');
    this.file = path.join(directory, 'watchdog-windows.json');
    this.identity = {version:1, processId, processStartedAt, executablePath};
    this.write = write;
    this.onStatusChange = onStatusChange;
    this.windows = new Map();
    this.persist();
  }

  persist() {
    this.write(this.file, JSON.stringify({...this.identity, windows:[...this.windows.values()]}),
      {encoding:'utf8', mode:0o600, fsync:true});
  }

  register(id, name) {
    const profileId = String(id || '').toLowerCase();
    if (!profilePattern.test(profileId)) return false;
    const cleanName = Array.from(String(name || '').replace(/[\x00-\x1f\x7f]/g, '').trim()).slice(0,100).join('') || '比特窗口';
    const previous = this.windows.get(profileId);
    if (previous?.name === cleanName) return true;
    this.windows.set(profileId, previous ? {...previous, name:cleanName} :
      {profileId, name:cleanName, status:'unknown', observedAt:null});
    this.persist();
    return true;
  }

  status(id) { return this.windows.get(String(id || '').toLowerCase())?.status; }

  observe(id, status, observedAt) {
    const profileId = String(id || '').toLowerCase();
    const previous = this.windows.get(profileId);
    if (!previous || !statuses.has(status)) return false;
    if (observedAt !== null && (!Number.isFinite(Date.parse(observedAt)) ||
        !/(?:Z|[+-]\d\d:\d\d)$/.test(observedAt))) return false;
    if (status !== 'unknown' && observedAt === null) return false;
    if (previous.observedAt && observedAt && Date.parse(observedAt) < Date.parse(previous.observedAt)) return false;
    this.windows.set(profileId, {...previous, status, observedAt});
    this.persist();
    if(previous.status!==status){
      this.onStatusChange?.();
      const outcome={valid:'ok',expired:'expired',needs_verification:'verify',unknown:'pending'}[status];
      executionLog('listing-tool','session',outcome,{windowId:profileId},outcome==='ok'?undefined:
        outcome==='pending'?'unconfirmed':outcome);
    }
    return true;
  }

  remove(id) {
    if (!this.windows.delete(String(id || '').toLowerCase())) return false;
    this.persist();
    this.onStatusChange?.();
    return true;
  }
}
