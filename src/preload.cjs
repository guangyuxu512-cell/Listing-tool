const {contextBridge,ipcRenderer} = require('electron');
const call = (name,input) => ipcRenderer.invoke('publisher:' + name,input);
contextBridge.exposeInMainWorld('publisher',Object.freeze({
  config:()=>call('config'),windows:()=>call('windows'),bit:input=>call('bit',input),vendorConcurrency:input=>call('vendor-concurrency',input),
  openProfile:input=>call('open-profile',input),feishu:input=>call('feishu',input),
  vendorConnect:input=>call('vendor-connect',input),shops:input=>call('shops',input),previous:()=>call('previous'),freight:input=>call('freight',input),
  cloudConnect:input=>call('cloud-connect',input),groups:()=>call('groups'),
  products:input=>call('products',input),select:input=>call('select',input),shopSettings:input=>call('shop-settings',input),
  preflight:input=>call('preflight',input),start:input=>call('start',input),stop:()=>call('stop'),
  checkGroup:input=>call('check-group',input),openProduct:input=>call('open-product',input),
  remotePair:input=>call('remote-pair',input),remoteEnable:input=>call('remote-enable',input),remoteStatus:()=>call('remote-status'),
  onRemoteState:handler=>ipcRenderer.on('publisher:remote-state',(_event,data)=>handler(data)),
  onCarrierPreparation:handler=>ipcRenderer.on('publisher:carrier-preparation',(_event,data)=>handler(data)),
  onResumeState:handler=>ipcRenderer.on('publisher:resume-state',(_event,data)=>handler(data)),
  onFeedback:handler=>ipcRenderer.on('publisher:feedback',(_event,data)=>handler(data)),
  onProgress:handler=>ipcRenderer.on('publisher:progress',(_event,data)=>handler(data)),
  onVerification:handler=>ipcRenderer.on('publisher:verification',(_event,data)=>handler(data)),
  onFinished:handler=>ipcRenderer.on('publisher:finished',(_event,data)=>handler(data))
}));
