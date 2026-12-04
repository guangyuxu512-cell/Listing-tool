// Isolated browser fixture: no network, real accounts, or publishing requests.
(() => {
  const listeners={},calls=[],ok=data=>Promise.resolve({ok:true,data});
  const config={bitPort:54345,hasBitKey:false,hasVendor:true,hasCloudToken:true,cloudBase:'https://pdc.example',
    profileId:'a'.repeat(32),profileName:'15 号 · 测试账号',shopIds:['1001','1002'],vendorConcurrency:4,feishu:{},remote:{},
    shopSettings:{'1001':{groupId:'g1',freightId:'2001',count:'100',saleType:'2'},
      '1002':{groupId:'g2',freightId:'2002',count:'300',saleType:'1'},
      '1003':{groupId:'g1',freightId:'2003',count:'',saleType:'2'},'1004':{groupId:'',freightId:'',count:'',saleType:''}}};
  const shops=[['1001','水物语'],['1002','海洋智选家居'],['1003','MyCookLab'],['1004','HuanYu']]
    .map(([id,name])=>({id,name,enabled:true}));
  const groups=[{id:'g1',name:'百货【待上架】',count:214},{id:'g2',name:'家居爆款池【精选】',count:500}];
  const jobs=[{id:'t1',shopId:'1001',shopName:'水物语',status:'running',createdAt:'2026-01-01',counts:{success:60,failed:2}}];
  const api={config:()=>ok(config),windows:()=>ok([{id:'b'.repeat(32),seq:41,name:'测试',running:true}]),
    shops:()=>ok(shops),groups:()=>ok(groups),freight:({shopId})=>ok({defaultId:'2'+shopId.slice(1),
      items:[{id:'2'+shopId.slice(1),name:'全国包邮（偏远除外）'}]}),storeTasks:()=>ok(jobs),
    tabList:()=>ok({activeId:'primary',tabs:[{id:'primary',title:'15 号 · 测试账号',shopCount:4,runningCount:1},
      {id:'second',title:'41 号 · 测试账号',shopCount:3,runningCount:1}]}),
    tabMeta:input=>{calls.push(['tabMeta',input]);return ok(true);},
    tabSwitch:input=>{calls.push(['tabSwitch',input]);return ok(true);},
    tabHide:input=>{calls.push(['tabHide',input]);return ok({running:true});},
    storeResult:({taskId})=>ok({status:'running',tasks:taskId==='t1'?Array.from({length:100},(_,i)=>
      ({shopId:'1001',productId:'p'+i,title:'测试商品 '+i,status:i<60?'success':i<62?'failed':'queued'})):[]}),
    storeStart:input=>{calls.push(['storeStart',input]);const tasks=input.targets.map((target,i)=>({
      id:'new'+i,shopId:target.shopId,shopName:target.shopName,status:'starting'}));return ok({tasks,rejected:[]});},
    storeStop:input=>{calls.push(['storeStop',input]);return ok(true);},
    shopSettings:input=>{calls.push(['shopSettings',input]);return ok(true);},
    select:input=>{calls.push(['select',input]);return ok(true);},windowControl:input=>{calls.push(['windowControl',input]);return ok(true);},
    openProfile:input=>{calls.push(['openProfile',input]);return ok(true);},
    autoLogin:input=>{calls.push(['autoLogin',input]);config.autoLogin={configured:!input.disable,enabled:!input.disable};return ok(config);},
    openProduct:input=>{calls.push(['openProduct',input]);return ok(true);}};
  for(const name of ['onTabs','onStoreTask','onStoreProgress','onStoreFinished','onVerification','onLoginState','onFeedback','onRemoteState'])
    api[name]=cb=>{listeners[name]=cb;};
  window.publisher=api;window.mockUI={calls,emit:(name,value)=>listeners[name]?.(value),addShop:shop=>shops.push(shop)};
})();
