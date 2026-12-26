import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {installMenu,windowShortcut} from '../../src/mac/menu.mjs';

function fixture(){
  const app=new EventEmitter(),win=new EventEmitter(),events=[];
  const record=what=>()=>events.push(what);
  app.getName=()=>'思余上架';app.getVersion=()=>'test';
  app.setActivationPolicy=value=>events.push(value);
  app.quit=()=>app.emit('before-quit',{preventDefault:record('defer')});
  win.close=record('close');
  const icon={sizes:[],addRepresentation({scaleFactor,buffer}){this.sizes.push([scaleFactor,buffer.height]);},
    setTemplateImage(v){this.template=v;}};
  const nativeImage={createEmpty:()=>icon,createFromNamedImage:()=>({
    isEmpty:()=>false,getAspectRatio:()=>1,resize:size=>({toPNG:()=>size})})};
  class Tray extends EventEmitter{
    setToolTip(text){this.name=text;}
    popUpContextMenu(items){this.items=items;}
    destroy(){events.push('destroy');}
  }
  const actions={show:record('show'),requestQuit:record('quit'),active:()=>1};
  const tray=installMenu({app,Tray,Menu:{buildFromTemplate:t=>t},nativeImage},win,actions);
  return {app,win,events,icon,tray};
}
test('Mac 菜单图标固定 18 点，打开和重新激活只显示原窗口',()=>{
  const {app,events,icon,tray}=fixture();
  assert.deepEqual(icon.sizes,[[1,18],[2,36]]);
  assert.equal(icon.template,true);
  for(const action of ['click','right-click']){
    tray.emit(action);
    assert.match(tray.items[1].label,/1$/);
    tray.items.find(i=>i.label==='打开思余上架').click();
  }
  app.emit('activate');assert.deepEqual(events,['show','show','show']);
});
test('主窗口切走和最小化都保留 Dock，关窗回菜单栏，重开恢复 Dock',()=>{
  const {win,events}=fixture();
  assert.deepEqual(events,[]);
  win.emit('show');win.emit('blur');win.emit('minimize');win.emit('restore');
  assert.deepEqual(events,['regular']);
  win.emit('close');win.emit('hide');
  assert.deepEqual(events,['regular','accessory']);
  win.emit('show');
  assert.deepEqual(events,['regular','accessory','regular']);
});
test('退出通过原工作区收尾，取消后仍可重开，实际关闭才移除菜单',()=>{
  const {app,win,events,tray}=fixture();
  tray.emit('click');tray.items.at(-1).click();
  assert.deepEqual(events,['defer','show','quit']);
  app.emit('activate');app.quit();win.emit('closed');
  assert.deepEqual(events.slice(3),['show','defer','show','quit','destroy']);
  assert.equal(app.listenerCount('before-quit'),0);assert.equal(app.listenerCount('activate'),0);
});
test('⌘W 仅请求关窗，⌘Q 才请求退出，不拦截其他输入',()=>{
  const {app,win,events}=fixture();
  for(const key of ['w','C','Q'])windowShortcut(app,win,{preventDefault:()=>events.push('handled')},{type:'keyDown',key,meta:true});
  assert.deepEqual(events,['handled','close','handled','defer','show','quit']);
});
