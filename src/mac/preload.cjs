const {contextBridge,ipcRenderer}=require('electron');
// The shared renderer uses the same {ok,data} contract. Only these queries cross IPC.
const call=(action,value)=>ipcRenderer.invoke('mac-read',action,value);
contextBridge.exposeInMainWorld('publisher',Object.freeze({
  preflightOnly:true,
  version:()=>call('version'),
  windows:()=>call('profiles'),
  openLogin:({profileId})=>call('open',profileId),
  vendorConnect:({profileId})=>call('connect',profileId),
  products:input=>call('products',input),
  preflight:input=>call('check',input)
}));
