import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {BitBrowserService} from './bitbrowser-service.ts';
import {VendorSession} from './vendor.js';
import {createVendorAuth} from './vendor-auth.js';
import {createVendorFetcher} from './vendor-transport.js';
import {CloudClient} from './cloud.js';
import {listShops,listFreight} from './shops.js';
import {inspectProducts} from './preflight-run.js';
import {ListingInspector} from './listing-inspector.js';
import {validateListingTargets,selectListingPlan} from './listing-selection.js';
import {VendorApi} from './vendor-api.js';
import {PublisherRunner} from './publisher.js';
import {PublisherProcess} from './publisher-process.js';
import {recoverPrevious,releaseResolvedCarrierLeases} from './recovery.js';
import {pendingTasks,sameAccount,pendingLocks,visibleJob,completedHistory} from './pending.js';
import {validSaleType} from './sale-mode.js';
import {isVendorFatal} from './vendor-fatal.js';
import {journalRevision,retryBackupJobs,carrierPendingInAccount} from './account-journal.js';
import {completionText, verificationFailureText, queueFeishuNotice, validFeishuWebhook} from './feishu.js';
import {createVendorPacer} from './vendor-pacer.js';
import {RemoteAgent} from './remote-agent.js';
import {verificationProgress} from './remote-progress.js';
import {DEFAULT_REMOTE_BASE} from './remote-client.js';
import {checkReports,publishReports} from './listing-feedback.js';
import {FeedbackDelivery} from './feedback-delivery.js';
import {safeMessage} from './safe-message.js';
import {CarrierPreparation} from './carrier-preparation.js';
import {RemoteCarrierLock} from './remote-carrier-lock.js';
import {BatchCache} from './batch-cache.js';
import path from 'node:path';

export {safeMessage} from './safe-message.js';

function profileName(window) {
  return (window.seq != null ? window.seq + ' 号' : '比特窗口') + (window.name ? ' · ' + window.name : '');
}

export function createWorkspace({store, notificationStore, directoryFor, boundProfile, openProfile, openExternal,
  claimProfile, publishCoordinator, templatePath, buildPayload, carrierPending, runSliderAttempt, publisherScript, engineDirectory,
  remoteAgentOptions={},carrierPreparationEnabled=false}) {
  let runner=null;
  let preflightRunning=false,preflightCancelled=false,prepared=null,starting=false,startCancelled=false,connecting=false,startController=null;
  let remoteAgent=null,remoteSender=null;
  let carrierTimer=null;
  const vendorPacer=createVendorPacer();
  const shopCache=new BatchCache();
  const handlers = new Map();
  const register = (name, fn) => { handlers.set(name, fn); };
  function requireIdle(){
    if(connecting)throw new Error('正在读取聚水潭登录，请稍后');
    if(runner||starting||preflightRunning)throw new Error('任务进行中，请先停止或等待完成');
  }
  async function config() {
    const [state, shared] = await Promise.all([store.read(), notificationStore.read()]);
    const feishu = shared.feishu || {};
    return {bitPort:state.bit.port,hasBitKey:!!state.bit.key, cloudBase:state.cloud.base,
      hasCloudToken:!!state.cloud.secret,hasVendor:!!state.vendor.secret && (!boundProfile || state.vendor.profileId===boundProfile.id),
      profileId:state.vendor.profileId,
      profileName:state.vendor.profileName || boundProfile?.name || '', boundProfileId:boundProfile?.id || '',
      feishu:{enabled:!!feishu.enabled, configured:!!feishu.webhook, hasSigningSecret:!!feishu.signingSecret},
      accountVersion:state.vendor.revision||'',shopIds:Array.isArray(state.selected.shopIds)?state.selected.shopIds:
        (state.selected.shopId?[state.selected.shopId]:[]),groupId:state.selected.groupId,
      shopSettings:state.selected.shopSettings || {},freightByShop:state.selected.freightByShop || {},
      carrierPreparation:carrierPreparationEnabled?carrierPreparation.status():null,
      remote:{base:state.remote?.base||DEFAULT_REMOTE_BASE,paired:!!state.remote?.workerToken,
        enabled:!!state.remote?.enabled,status:remoteAgent?.status||'未配对'}};
  }
  async function bitService() {
    const state = await store.read();
    return new BitBrowserService(() => ({port:state.bit.port,token:state.bit.key ? store.decrypt(state.bit.key) : null}));
  }
  async function cloudClient() {
    const state = await store.read();
    return new CloudClient(state.cloud.base,store.decrypt(state.cloud.secret));
  }
  const feedbackDelivery=new FeedbackDelivery({directoryFor,cloudClient});
  const queueFeedback=feedbackDelivery.queue.bind(feedbackDelivery);
  const vendorAuth=createVendorAuth({store,boundProfile,bitService,openSession:port=>VendorSession.open(port)});
  const vendorFetcher=createVendorFetcher({store,bitService,vendorPacer,runSliderAttempt,notifyVerificationFailure});
  const carrierPreparation=new CarrierPreparation({directoryFor,
    getAuth:async()=>{
      const state=await store.read();
      if(!state.vendor?.secret||!state.vendor.profileId||
        (boundProfile&&state.vendor.profileId!==boundProfile.id))return null;
      const ports=await (await bitService()).ports();
      if(!ports[state.vendor.profileId])return null;
      return vendorAuth({refresh:true});
    },
    openTransport:async(auth,isCancelled)=>{
      const transport=await vendorFetcher(auth,{isCancelled});
      return {...transport,api:new VendorApi(auth,transport.fetcher)};
    },
    onChange:status=>{
      if(remoteSender&&!remoteSender.isDestroyed())remoteSender.send('publisher:carrier-preparation',status);
    }});
  const startCarrierPreparation=()=>{if(carrierPreparationEnabled&&!runner&&!preflightRunning&&!starting&&!connecting)carrierPreparation.start();};
  async function withVendorFetcher(auth,work){
    const transport=await vendorFetcher(auth);
    try{return await work(transport.fetcher);}finally{transport.close();}
  }

  async function notifyVerificationFailure(name,reason) {
    const settings=(await notificationStore.read()).feishu;
    if(!settings?.enabled)return;
    await queueFeishuNotice({webhook:notificationStore.decrypt(settings.webhook),
      signingSecret:notificationStore.decrypt(settings.signingSecret),text:verificationFailureText(name,reason)});
  }

  async function notifyCompletion(job, name) {
    try {
      const settings = (await notificationStore.read()).feishu;
      if (!settings?.enabled) return null;
      await queueFeishuNotice({webhook:notificationStore.decrypt(settings.webhook),
        signingSecret:notificationStore.decrypt(settings.signingSecret), text:completionText(job, name)});
      return {sent:true, message:'飞书通知已发送'};
    } catch (error) { return {sent:false, message:safeMessage(error)}; }
  }

  async function remoteCarrierLock(auth,profileId) {
    const state=await store.read(),remote=state.remote;
    if(!remote?.workerToken || remote.profileId!==profileId || remote.accountKey!==auth.accountKey)return null;
    return new RemoteCarrierLock({client:remoteAgent.clientFactory(remote.base||DEFAULT_REMOTE_BASE),
      token:store.decrypt(remote.workerToken),profileId,accountKey:auth.accountKey});
  }

  async function acquireCarrier(accountKey, key, signal, tryOnly=false,remoteLock=null) {
    const localRelease=tryOnly?publishCoordinator.tryAcquireCarrier(key,signal):await publishCoordinator.acquireCarrier(key,signal);
    if(!localRelease)return null;
    try {
      if (carrierPending(accountKey,key)||carrierPendingInAccount(directoryFor(accountKey),key))
        throw Object.assign(new Error('这份货源仍有结果待确认'),{code:'CARRIER_WAITING'});
      if(!remoteLock)return localRelease;
      const remoteRelease=await remoteLock.acquire(key,{signal,tryOnly});
      if(!remoteRelease){localRelease();return null;}
      const release=async options=>{try{await remoteRelease(options);}finally{localRelease();}};
      release.remoteLeaseId=remoteRelease.remoteLeaseId;
      release.beginWrite=remoteRelease.beginWrite;
      return release;
    } catch (error) { localRelease(); throw error; }
  }

  register('config', config);
  register('open-product', async input => {
    const id=String(input.productId||'');
    if(!/^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$/i.test(id))throw new Error('商品 ID 无效');
    if(typeof openExternal!=='function')throw new Error('无法打开商品库');
    const {cloud}=await store.read();let base;
    try{base=new URL(cloud.base);}catch{throw new Error('商品库地址无效');}
    if(base.protocol!=='https:'||base.username||base.password||base.search||base.hash)throw new Error('商品库地址无效');
    base.pathname=base.pathname.replace(/\/+$/,'')+'/';
    base.hash='/products?productId='+encodeURIComponent(id);
    await openExternal(base.href);return true;
  });
  register('windows', async () => {
    const bit = await bitService();
    const [windows, ports] = await Promise.all([bit.listWindows(),bit.ports()]);
    return windows.map(item => ({id:item.id,name:item.name,seq:item.seq,running:!!ports[item.id]}));
  });
  register('open-profile', async input => {
    const id = String(input.profileId || '');
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('请选择比特窗口');
    const windows = await (await bitService()).listWindows();
    const win = windows.find(item => item.id === id);
    if (!win) throw new Error('找不到这个比特窗口');
    await openProfile({id, name:profileName(win)}, await store.read());
    return true;
  });
  register('feishu', async input => {
    const replace = String(input.webhook || '').trim();
    const signingSecret = String(input.signingSecret || '').trim();
    if (signingSecret.length > 256 || /[\r\n]/.test(signingSecret)) throw new Error('飞书签名密钥无效');
    const webhook = replace ? validFeishuWebhook(replace) : '';
    await notificationStore.update(state => {
      const old = state.feishu || {webhook:'', signingSecret:''};
      if (input.disable === true) {state.feishu = {...old, enabled:false};return;}
      if (!webhook && !old.webhook) throw new Error('请填写飞书机器人 Webhook');
      const changed = webhook && webhook !== notificationStore.decrypt(old.webhook);
      state.feishu = {enabled:true, webhook:webhook ? notificationStore.encrypt(webhook) : old.webhook,
        signingSecret:signingSecret ? notificationStore.encrypt(signingSecret) : changed ? '' : old.signingSecret};
    });
    return config();
  });
  register('bit', async input => {
    requireIdle();
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('比特 API 端口无效');
    const key = String(input.key || '').trim();
    if (/[\r\n]/.test(key)) throw new Error('比特 API 密钥无效');
    const encrypted = key ? store.encrypt(key) : null;
    await store.update(state => {state.bit.port=port;if(encrypted)state.bit.key=encrypted;});
    return config();
  });
  register('vendor-connect', async input => {
    requireIdle();
    const id = String(input.profileId || '');
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('请选择比特窗口');
    if (boundProfile && id !== boundProfile.id) throw new Error('请为其他比特配置另开上架窗口');
    connecting=true;
    let session,unclaim,connected=false;
    try {
      await carrierPreparation.stop();
      carrierPreparation.reset();
      unclaim=await claimProfile(id);
      const bit = await bitService();
      const [windows,ports] = await Promise.all([bit.listWindows(),bit.ports()]);
      const win = windows.find(x => x.id === id);
      if (!win || !ports[id]) throw new Error('请先打开所选比特窗口，并登录聚水潭');
      session = await VendorSession.open(ports[id]);
      const auth = {token:session.token,gwfp:session.env.gwfp,version:session.env.version || '',
        accountKey:session.account.key,companyKey:session.account.companyKey};
      const shops = await listShops(auth,session.fetch.bind(session));
      shopCache.delete(['shops',auth.accountKey]);
      await shopCache.get(['shops',auth.accountKey],()=>shops);
      const encrypted = store.encrypt(JSON.stringify(auth));
      const name = profileName(win);
      const before=await store.read();
      let oldAccount='';
      try { if(before.vendor.secret)oldAccount=JSON.parse(store.decrypt(before.vendor.secret)).accountKey || ''; } catch {}
      await store.update(state => {
        const old = state.vendor.secret ? state.vendor.profileId : '';
        state.vendor = {profileId:id,profileName:name,secret:encrypted,
          revision:old!==id || oldAccount!==auth.accountKey ? randomUUID() : (state.vendor.revision||randomUUID())};
        if (oldAccount && oldAccount !== auth.accountKey) {state.selected.freightByShop={};state.selected.shopSettings={};}
        if (old !== id || oldAccount !== auth.accountKey) state.selected.shopIds=[];
        else state.selected.shopIds=(state.selected.shopIds || []).filter(id=>shops.some(shop=>shop.enabled && shop.id===id));
        delete state.selected.shopId;
      });
      prepared=null;
      connected=true;
      return {shops,profileName:name,config:await config()};
    } finally { session?.close();unclaim?.();connecting=false;if(connected)startCarrierPreparation(); }
  });
  register('shops', async (input,event) => {const auth=await vendorAuth({refresh:true});
    try{queueFeedback(await cloudClient(),auth.accountKey,[],event.sender);}catch{}
    if(input?.force===true)shopCache.delete(['shops',auth.accountKey]);
    return withVendorFetcher(auth,fetcher=>shopCache.get(['shops',auth.accountKey],()=>listShops(auth,fetcher)));});
  register('previous', async () => {
    if(runner || preflightRunning || starting)return null;
    const auth=await vendorAuth({refresh:true});
    const {vendor}=await store.read();
    const release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey});
    try {
      return await withVendorFetcher(auth,async fetcher=>{
        const directory=directoryFor(auth.accountKey),job=await recoverPrevious({directory,
          api:new VendorApi(auth,fetcher),accountKey:auth.accountKey});
        try {const lock=await remoteCarrierLock(auth,vendor.profileId);
          await releaseResolvedCarrierLeases({directory,job,accountKey:auth.accountKey,
            releaseConfirmed:lock?value=>lock.releaseConfirmed(value):undefined});}catch{}
        return visibleJob(job,auth.accountKey);
      });
    } finally { release(); }
  });
  register('freight', async input => {
    const auth=await vendorAuth({refresh:true});
    return withVendorFetcher(auth,async fetcher=>{
      const shops=await shopCache.get(['shops',auth.accountKey],()=>listShops(auth,fetcher));
      if (!shops.some(shop => shop.enabled && shop.id === String(input.shopId || ''))) throw new Error('请选择当前账号下的可用店铺');
      return listFreight(auth,input.shopId,fetcher);
    });
  });
  register('cloud-connect', async input => {
    requireIdle();
    const current = await store.read();
    const base = String(input.base || '').trim();
    const token = String(input.token || '').trim() || store.decrypt(current.cloud.secret);
    const cloud = new CloudClient(base, token);
    const groups = await cloud.groups();
    const secret = store.encrypt(token);
    await store.update(state => {
      if (state.cloud.base !== cloud.base || !groups.some(g=>g.id===state.selected.groupId)) state.selected.groupId='';
      state.cloud={base:cloud.base,secret};
    });
    prepared=null;
    return {groups,config:await config()};
  });
  register('groups', async () => (await cloudClient()).groups());
  register('products', async input => (await cloudClient()).products(input));
  register('select', async input => {
    requireIdle();
    const shopIds=Array.isArray(input.shopIds)?[...new Set(input.shopIds.map(String))]:[];
    const groupId = String(input.groupId || '');
    if (shopIds.length>100 || shopIds.some(id=>!/^\d+$/.test(id))) throw new Error('店铺无效');
    if (groupId && !/^[a-f0-9-]{36}$/i.test(groupId)) throw new Error('分组无效');
    await store.update(state => {state.selected={...state.selected,shopIds,groupId};delete state.selected.shopId;});
    prepared=null;
    return true;
  });
  register('shop-settings', async input => {
    requireIdle();
    const shopId=String(input.shopId || ''), freightId=String(input.freightId ?? ''),groupId=String(input.groupId || '');
    const count=String(input.count ?? '').trim();
    if (!/^\d+$/.test(shopId) || (freightId && !/^\d+$/.test(freightId))) throw new Error('运费模板无效');
    if (groupId && !/^[a-f0-9-]{36}$/i.test(groupId)) throw new Error('商品库分组无效');
    if (count && (!/^\d+$/.test(count) || Number(count)<1 || !Number.isSafeInteger(Number(count)))) throw new Error('发布数量无效');
    await store.update(state => {
      state.selected.shopSettings ||= {};
      state.selected.shopSettings[shopId]={groupId,freightId,count};
    });
    prepared=null;
    return true;
  });
  register('check-group', async (input,event) => {
    requireIdle();
    const targets=Array.isArray(input.targets)?input.targets:[];
    validateListingTargets(targets);
    preflightRunning=true;preflightCancelled=false;prepared=null;
    let transport,release,cloud,auth,unsent=[];
    const results=[],verification={};
    const flush=()=>{if(cloud&&auth&&unsent.length){queueFeedback(cloud,auth.accountKey,checkReports(unsent,undefined,{accountKey:auth.accountKey}),event.sender);unsent=[];}};
    try {
      await carrierPreparation.stop();
      cloud=await cloudClient();auth=await vendorAuth({refresh:true});
      const {vendor}=await store.read();
      release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey,accountKey:auth.accountKey,
        shopIds:targets.map(t=>String(t.shopId))});
      transport=await vendorFetcher(auth,{verification,isCancelled:()=>preflightCancelled,
        onVerification:state=>{if(!event.sender.isDestroyed())event.sender.send('publisher:verification',{state});}});
      const fetcher=transport.fetcher,[shops,groups]=await Promise.all([listShops(auth,fetcher),cloud.groups()]);
      const pools=new Map();
      const inspector=new ListingInspector({cloud,auth,vendor:new VendorApi(auth,fetcher),fetcher,
        cancelled:()=>preflightCancelled});
      for(const target of targets){
        if(preflightCancelled)throw new Error('已停止');
        const shop=shops.find(s=>s.enabled&&s.id===String(target.shopId)),groupId=String(target.groupId);
        if(!shop)throw new Error('所选店铺不在当前聚水潭账号中');
        if(!groups.some(group=>group.id===groupId))throw new Error(shop.name+'的商品库分组不可用');
        let pool=pools.get(groupId);
        if(!pool){
          pool=[];let offset=0,total=null;
          for(;;){
            if(preflightCancelled)throw new Error('已停止');
            const page=await cloud.products({groupId,offset,limit:200});
            if(total===null)total=page.total;
            else if(total!==page.total)throw new Error('商品库分组内容发生变化，请重新检查');
            pool.push(...page.items.map(row=>row.id));
            if(!page.items.length||offset+page.items.length>=total)break;
            offset+=page.items.length;
          }
          if(new Set(pool).size!==total)throw new Error('商品库分组内容发生变化，请重新检查');
          pools.set(groupId,pool);
        }
        const previousPlatform=await inspector.loadHistory(pool);
        const result={shopId:shop.id,shopName:shop.name,groupId,reports:[]};results.push(result);
        let passed=0,failed=0;
        const progress=completed=>{if(!event.sender.isDestroyed())event.sender.send('publisher:progress',{
          phase:'check',shopId:shop.id,shopName:shop.name,completed,total:pool.length,success:passed,failed});};
        progress(0);
        await inspectProducts(pool,productId=>inspector.checkFresh({shop,groupId},productId,{past:previousPlatform,notify:false}),
          {cancelled:()=>preflightCancelled,onResult:(report,completed)=>{
          result.reports.push(report);unsent.push({shopId:shop.id,shopName:shop.name,groupId,reports:[report]});
          if(report.issues.length)failed++;else passed++;progress(completed);
          if(unsent.length>=25)flush();
        }});
      }
      return {results:results.map(row=>({...row,reports:row.reports.map(({sourceEvidence,...report})=>report)}))};
    } catch(error) {
      if(!results.length)throw error;
      return {results:results.map(row=>({...row,reports:row.reports.map(({sourceEvidence,...report})=>report)})),
        stopped:preflightCancelled,error:preflightCancelled?'已停止':safeMessage(error)};
    } finally {flush();transport?.close();release?.();preflightRunning=false;startCarrierPreparation();}
  });
  register('preflight', async (input,event) => {
    requireIdle();
    if(!validSaleType(input.saleType))throw new Error('请选择上架方式');
    if(input.allowRepeat!==undefined && typeof input.allowRepeat!=='boolean')throw new Error('重复上架设置无效');
    if(input.stream!==undefined && typeof input.stream!=='boolean')throw new Error('检查模式无效');
    const targets=Array.isArray(input.targets)?input.targets:[];
    const candidates=input.candidates && typeof input.candidates==='object'?input.candidates:{};
    validateListingTargets(targets,{freight:true});
    preflightRunning=true;preflightCancelled=false;
    prepared=null;
    let transport,release,cloud,auth,unsent=[];
    const verification={};
    const ensureRunning=()=>{if(preflightCancelled)throw new Error('已停止');};
    const flush=()=>{if(cloud&&auth&&unsent.length){queueFeedback(cloud,auth.accountKey,checkReports(unsent,undefined,{accountKey:auth.accountKey}),event.sender);unsent=[];}};
    try {
      await carrierPreparation.stop();
      cloud=await cloudClient();auth=await vendorAuth({refresh:true});
      const {vendor}=await store.read();
      const directory=directoryFor(auth.accountKey);
      release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey,accountKey:auth.accountKey,shopIds:targets.map(t=>String(t.shopId))});
      ensureRunning();
      transport=await vendorFetcher(auth,{verification,isCancelled:()=>preflightCancelled,
        onVerification:state=>{if(!event.sender.isDestroyed())event.sender.send('publisher:verification',{state});}});
      const fetcher=transport.fetcher,shops=await listShops(auth,fetcher);
      const previous=await recoverPrevious({directory,api:new VendorApi(auth,fetcher),accountKey:auth.accountKey});
      const sharedCarrierLock=await remoteCarrierLock(auth,vendor.profileId);
      await releaseResolvedCarrierLeases({directory,job:previous,accountKey:auth.accountKey,
        releaseConfirmed:sharedCarrierLock?value=>sharedCarrierLock.releaseConfirmed(value):undefined});
      const allPending=pendingTasks(previous),relatedPending=allPending.filter(task=>sameAccount(task,auth.accountKey));
      const previousForAccount=visibleJob(previous,auth.accountKey);
      const completed=completedHistory([previousForAccount,...retryBackupJobs(directory,auth.accountKey)],auth.accountKey);
      let locks={unknown:false,keys:[]};
      if(relatedPending.length){
        const template=JSON.parse(fs.readFileSync(templatePath,'utf8'));
        locks=await pendingLocks({tasks:relatedPending,cloud,template});
        if(locks.unknown)return {blocked:true,previous:previousForAccount};
      }
      const plan=await selectListingPlan({targets,candidates,shops,cloud,completed,relatedPending,
        readFreight:shopId=>listFreight(auth,shopId,fetcher),allowRepeat:input.allowRepeat===true,
        deferFreight:input.stream===true,ensureRunning});
      if(!plan)return {blocked:true,previous:previousForAccount};
      if(event.remoteTask&&plan.reduce((sum,target)=>sum+target.productIds.length,0)>10000)
        throw new Error('单次远程任务最多处理 10000 条商品，请拆分任务');
      if(input.stream===true){
        // Reserve the exact selection, but inspect each item in the worker
        // immediately before submission instead of waiting for the whole set.
        const results=plan.map(target=>({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,
          reports:target.productIds.map(id=>({id,title:'',issues:[],pendingCheck:true}))}));
        prepared={id:randomUUID(),plan,results,streamChecks:true,saleType:input.saleType,accountKey:auth.accountKey,
          profileId:vendor.profileId,journalRevision:journalRevision(directory),pendingTasks:allPending,
          completedTasks:completed,pendingLocks:locks,verification};
        return {planId:prepared.id,results};
      }
      const inspector=new ListingInspector({cloud,auth,vendor:new VendorApi(auth,fetcher),fetcher,
        cancelled:()=>preflightCancelled});
      const results=[];
      for(const target of plan){
        ensureRunning();
        const previousPlatform=await inspector.loadHistory(target.productIds);
        ensureRunning();
        let passed=0,failed=0;
        const progress=(completed)=>{if(!event.sender.isDestroyed())event.sender.send('publisher:progress',{
          phase:'check',shopId:target.shop.id,shopName:target.shop.name,completed,total:target.productIds.length,
          success:passed,failed});};
        progress(0);
        const reports=await inspectProducts(target.productIds,productId=>inspector.checkFresh(target,productId,{past:previousPlatform,notify:false}),
          {cancelled:()=>preflightCancelled,onResult:(report,completed)=>{
          if(report.issues.length)failed++;else passed++;
          unsent.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[report]});
          if(unsent.length>=25)flush();
          progress(completed);
        }});
        results.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports});
      }
      ensureRunning();prepared={id:randomUUID(),plan,results,saleType:input.saleType,accountKey:auth.accountKey,
        profileId:vendor.profileId,journalRevision:journalRevision(directory),pendingTasks:allPending,
        completedTasks:completed,pendingLocks:locks,verification};
      // Internal lookup evidence is passed to the worker, not the renderer.
      const publicResults=results.map(result=>({...result,reports:result.reports.map(({sourceEvidence,...report})=>report)}));
      return {planId:prepared.id,results:publicResults};
    } finally {flush();transport?.close();release?.();preflightRunning=false;}
  });
  register('start', async (input,event) => {
    requireIdle();
    if(!prepared || String(input.planId||'')!==prepared.id)throw new Error('请重新检查当前商品');
    if(!prepared.results.some(result=>result.reports.some(report=>!report.issues.length)))throw new Error('没有通过检查的商品');
    starting=true;startCancelled=false;startController=new AbortController();
    let transport, release;
    try {
      await carrierPreparation.stop();
      const auth=await vendorAuth({refresh:true}),cloud=await cloudClient();
      const {vendor}=await store.read();
      if(auth.accountKey!==prepared.accountKey || vendor.profileId!==prepared.profileId){prepared=null;throw new Error('聚水潭账号已切换，请刷新店铺后重新选择');}
      const sharedCarrierLock=await remoteCarrierLock(auth,vendor.profileId);
      if(startCancelled){prepared=null;return {started:false,stopped:true};}
      release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey,accountKey:auth.accountKey,
        shopIds:prepared.plan.map(target=>target.shop.id)});
      const directory=directoryFor(auth.accountKey);
      if(journalRevision(directory)!==prepared.journalRevision){prepared=null;throw new Error('上架记录已更新，请重新检查');}
      transport=await vendorFetcher(auth,{verification:prepared.verification,isCancelled:()=>startCancelled||!!runner?.stopRequested,
        onVerification:state=>{if(!event.sender.isDestroyed())event.sender.send('publisher:verification',{state});}});
      if(startCancelled){prepared=null;return {started:false,stopped:true};}
      const template=JSON.parse(fs.readFileSync(templatePath,'utf8'));
      const carrierCandidates=carrierPreparationEnabled?
        await carrierPreparation.ensureFirstPage(auth.accountKey,new VendorApi(auth,transport.fetcher),startController.signal):null;
      if(startCancelled){prepared=null;return {started:false,stopped:true};}
      const chosen=prepared;prepared=null;
      if(carrierPreparationEnabled){chosen.carrierCandidates=carrierCandidates;chosen.requirePreparedCarriers=true;}
      const sender=event.sender;
      const onProgress=data=>{if(!sender.isDestroyed())sender.send('publisher:progress',data);};
      const onCheck=row=>queueFeedback(cloud,auth.accountKey,checkReports([row],undefined,{accountKey:auth.accountKey}),sender);
      const onRecover=async task=>{
        queueFeedback(cloud,auth.accountKey,publishReports({tasks:[task]},chosen),sender);
        if(!task.carrierLeaseId||!sharedCarrierLock)return false;
        try{await sharedCarrierLock.releaseConfirmed(task.carrierLeaseId);return true;}catch{return false;}
      };
      const onVerification=state=>{if(!sender.isDestroyed())sender.send('publisher:verification',{state});};
      let workerInput=chosen;
      if(publisherScript){
        runner=new PublisherProcess({script:publisherScript,directory,vendorFetch:transport.fetcher,
          acquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,false,sharedCarrierLock),
          tryAcquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,true,sharedCarrierLock),
          onProgress,onCheck,onRecover,onVerification,onRateLimited:()=>vendorPacer.blockFor(),onVerificationFailure:reason=>notifyVerificationFailure(vendor.profileName,reason)});
        workerInput={auth,cloud:{base:cloud.base,token:cloud.token},live:transport.live,port:transport.port,
          template,prepared:chosen,directory,engineDirectory,vendorLastStartedAt:vendorPacer.lastStartedAt(),useParentVendor:true};
      }else{
        runner=new PublisherRunner({cloud,api:new VendorApi(auth,transport.fetcher),auth,template,engine:buildPayload,directory,fetcher:transport.fetcher,
          acquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,false,sharedCarrierLock),
          tryAcquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,true,sharedCarrierLock),onProgress,onCheck,onRecover});
      }
      const current=runner,currentTransport=transport,releaseRun=release;
      const finish=async (job,error)=>{
        try {
          const finished=job || {...current.job,status:'error',saleType:chosen.saleType};
          queueFeedback(cloud,auth.accountKey,publishReports(finished,chosen),sender);
          const notification=await notifyCompletion(finished,vendor.profileName);
          const tasks=[...(finished.pendingTasks||[]).filter(t=>sameAccount(t,auth.accountKey)),...(finished.tasks||[])].map(t=>({
            shopId:t.shopId,shopName:t.shopName,productId:t.productId,title:t.title,status:t.status,message:t.message,result:t.result||null}));
          const result=error ? {status:'error',error:safeMessage(error),tasks} : {status:job.status,tasks};
          if(!sender.isDestroyed())sender.send('publisher:finished',{...result,notification});
        } finally {
          currentTransport.close();releaseRun();if(runner===current)runner=null;startCarrierPreparation();
        }
      };
      current.run(workerInput).then(job=>finish(job),error=>finish(null,error)).catch(error=>console.error(safeMessage(error)));
      transport=null;release=null;
      return {started:true};
    } finally {transport?.close();release?.();starting=false;startController=null;if(!runner)startCarrierPreparation();}
  });
  register('stop', async () => {
    if(preflightRunning)preflightCancelled=true;
    if(starting){startCancelled=true;startController?.abort();}
    if(runner)runner.stop();
    return {stopping:!!(runner||preflightRunning||starting)};
  });

  async function remoteCatalog(){
    const state=await store.read(),auth=await vendorAuth({refresh:true});
    if(!state.remote?.accountKey||auth.accountKey!==state.remote.accountKey)throw new Error('浏览器账号已变化');
    const cloud=await cloudClient();
    const [groups,data]=await Promise.all([cloud.groups(),withVendorFetcher(auth,async fetcher=>{
      const shops=await listShops(auth,fetcher),freights={};
      for(const shop of shops.filter(item=>item.enabled)){
        try{const value=await listFreight(auth,shop.id,fetcher);
          freights[shop.id]=value.items.map(({id,name})=>({id,name}));}
        catch(error){if(isVendorFatal(error))throw error;}
      }
      return {shops,freights};
    })]);
    const latest=await store.read();
    if(latest.remote?.accountKey!==auth.accountKey || latest.vendor?.profileId!==state.remote.profileId)
      throw new Error('浏览器账号已变化');
    const selected=(latest.selected.shopIds||[]).map(shopId=>({shopId,...(latest.selected.shopSettings?.[shopId]||{})}))
      .filter(row=>row.groupId&&row.freightId).map(({shopId,groupId,freightId})=>({shopId,groupId,freightId}));
    return {...data,groups,selected};
  }

  async function executeRemote(task,hooks){
    const state=await store.read(),auth=await vendorAuth({refresh:true});
    if(!state.remote?.accountKey||auth.accountKey!==state.remote.accountKey)throw new Error('浏览器账号已变化，请重新配对');
    let finish,started=false,lastProgress={};
    if(remoteSender&&!remoteSender.isDestroyed())remoteSender.send('publisher:remote-state',{busy:true});
    const finished=new Promise(resolve=>{finish=resolve;});
    const sender={isDestroyed:()=>!remoteSender||remoteSender.isDestroyed(),send:(channel,value)=>{
      if(remoteSender&&!remoteSender.isDestroyed())remoteSender.send(channel,value);
      if(channel==='publisher:progress'){lastProgress=value;hooks.onProgress(value);}
      if(channel==='publisher:verification'){
        const progress=verificationProgress(lastProgress,value?.state);
        if(progress)hooks.onProgress(progress);
      }
      if(channel==='publisher:finished')finish(value);
    }};
    try{
      const checked=await handlers.get('preflight')({...task.payload,stream:true},{sender,remoteTask:true});
      if(checked.blocked)return {status:'error',error:'上次提交结果待确认',requiresReview:true};
      const rows=(checked.results||[]).flatMap(result=>result.reports.map(report=>({
        shopId:result.shopId,shopName:result.shopName,productId:report.id,title:report.title||'',
        status:'failed',message:(report.issues||[]).join('；')})));
      if(!checked.results?.some(result=>result.reports.some(report=>!report.issues.length)))
        return {status:'finished',tasks:rows};
      if(!prepared||prepared.accountKey!==state.remote.accountKey)throw new Error('浏览器账号已变化，请重新配对');
      prepared.remoteTaskId=task.taskId;
      const currentIds=new Set(rows.map(row=>JSON.stringify([row.shopId,row.productId])));
      const result=await handlers.get('start')({planId:checked.planId},{sender});
      if(!result?.started)return {status:'error',error:'任务未启动'};
      started=true;
      const outcome=await finished;
      return {...outcome,requiresReview:outcome.status==='error',
        tasks:(outcome.tasks||[]).filter(row=>currentIds.has(JSON.stringify([row.shopId,row.productId])))};
    } catch(error) {
      if(started)error.requiresReview=true;
      throw error;
    } finally {
      if(!started&&remoteSender&&!remoteSender.isDestroyed())remoteSender.send('publisher:remote-state',{busy:false});
    }
  }

  async function recoverRemote(taskId){
    const state=await store.read(),auth=await vendorAuth({refresh:false});
    if(!state.remote?.accountKey||auth.accountKey!==state.remote.accountKey)return null;
    const file=path.join(directoryFor(auth.accountKey),'publisher-job.json');
    let job;try{job=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
    if(job.remoteTaskId!==taskId || !Array.isArray(job.tasks) || !['finished','stopped'].includes(job.status))return null;
    return {status:job.status,tasks:job.tasks};
  }

  remoteAgent=new RemoteAgent({store,execute:executeRemote,recover:recoverRemote,catalog:remoteCatalog,
    busy:()=>!!(runner||preflightRunning||starting||connecting),
    isReady:async()=>{
      const state=await store.read();
      try{return !!(await (await bitService()).ports())[state.vendor?.profileId];}
      catch{return false;}
    },...remoteAgentOptions});
  register('remote-pair',async input=>{
    requireIdle();
    if(!await remoteAgent.isReady())throw new Error('请先打开所选比特窗口');
    await vendorAuth({refresh:true});
    await remoteAgent.pair(input.base||DEFAULT_REMOTE_BASE,input.pairCode);return config();
  });
  register('remote-enable',async input=>{
    requireIdle();if(typeof input.enabled!=='boolean')throw new Error('远程设置无效');
    await remoteAgent.setEnabled(input.enabled);return config();
  });
  register('remote-status',config);

  return {handlers, get busy(){return !!(runner || preflightRunning || starting);},
    stop:()=>handlers.get('stop')(),startRemote:sender=>{
      remoteSender=sender;remoteAgent.start();startCarrierPreparation();
      if(carrierPreparationEnabled&&!carrierTimer){carrierTimer=setInterval(startCarrierPreparation,30*60*1000);carrierTimer.unref?.();}
    },
    closeRemote:()=>{remoteAgent.close();if(carrierTimer)clearInterval(carrierTimer);carrierTimer=null;void carrierPreparation.close();}};
}
