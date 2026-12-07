import fs from 'node:fs';
import path from 'node:path';

const initial = () => ({version:1, bit:{port:54345,key:''}, cloud:{base:'https://pdc.mysiyuai.top',secret:''},
  vendor:{profileId:'',profileName:'',secret:''}, selected:{shopIds:[],groupId:'',shopSettings:{}}});

export class StateStore {
  constructor(directory, safeStorage, connections = {}) {
    this.safeStorage = safeStorage;
    fs.mkdirSync(directory, {recursive:true});
    this.file = path.join(directory, 'publisher-state.json');
    if (fs.existsSync(this.file)) this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    else {
      this.data = initial();
      if (connections.bit) this.data.bit = structuredClone(connections.bit);
      if (connections.cloud) this.data.cloud = structuredClone(connections.cloud);
    }
    if (this.data.version !== 1 || !this.data.bit || !this.data.cloud || !this.data.vendor || !this.data.selected) {
      throw new Error('本地设置文件无法读取');
    }
    this.pending = Promise.resolve();
    this.pendingUpdates = 0;
  }
  async read() { await this.pending; return structuredClone(this.data); }
  // Used immediately before dispatch, in the same event-loop turn as spawn.
  readCurrent() {
    if(this.pendingUpdates)throw Object.assign(new Error('账号设置正在更新'),{code:'STATE_UPDATE_PENDING'});
    return structuredClone(this.data);
  }
  update(fn) {
    this.pendingUpdates++;
    const next = this.pending.then(() => {
      try {
        const state = structuredClone(this.data);
        const result = fn(state);
        const temp = this.file + '.tmp';
        fs.writeFileSync(temp, JSON.stringify(state, null, 2), {encoding:'utf8', mode:0o600});
        fs.renameSync(temp, this.file);
        this.data = state;
        return result;
      } finally { this.pendingUpdates--; }
    });
    this.pending = next.catch(() => {});
    return next;
  }
  encrypt(value) {
    if (!this.safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用');
    return this.safeStorage.encryptString(String(value)).toString('base64');
  }
  decrypt(value) {
    if (!value) return '';
    try { return this.safeStorage.decryptString(Buffer.from(value, 'base64')); }
    catch { throw new Error('读取保存的登录信息失败，请重新连接'); }
  }
}
