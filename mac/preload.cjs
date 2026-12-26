const {contextBridge,ipcRenderer}=require('electron');
const actions=['version','profiles','open','connect','products','check'];
contextBridge.exposeInMainWorld('listing',Object.fromEntries(actions.map(action=>[action,
  value=>ipcRenderer.invoke('mac-read',action,value)])));
