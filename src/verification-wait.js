import {autoVerificationFlow,refreshSlider,sliderVisible} from './verification-auto.js';

export const DETAIL_PATH = '/api/goods/goods/queryGoodsDetail';
const ORIGIN = 'https://gyl.scm121.com';

export function verificationRequired(message = '聚水潭要求安全验证，请在比特窗口完成验证后重试') {
  return Object.assign(new Error(message), {code:'10209998', beforeRequest:true});
}

export function checkStopped(session) {
  if (session.isCancelled?.()) throw Object.assign(new Error('已停止'), {code:'STOPPED', beforeRequest:true});
}

export function detailIds(body) {
  try {
    const data = JSON.parse(body);
    const spu = String(data?.itemSpuId ?? ''), co = String(data?.itemCoId ?? '');
    if (/^[a-z0-9_-]{1,100}$/i.test(spu) && /^\d{1,30}$/.test(co)) return {spu, co};
  } catch {}
  return null;
}

// Observe the read ordinarily made by the platform's product page while the
// user completes verification in BitBrowser.
export async function waitForVerifiedDetail(session, body, {existingPage = null, retryOriginal = null} = {}) {
  const ids = detailIds(body);
  if (!ids) throw verificationRequired();
  let page, unsubscribe, timer, interval, autoTask;
  try {
    checkStopped(session);
    page = existingPage || await session.openVerificationPage();
    checkStopped(session);
    const requests = new Map(), providerRequests=new Set();
    let settle,done=false,riskCount=0,latestVerdict={version:0,passed:null};
    const completed = new Promise(resolve => { settle = value=>{if(!done){done=true;resolve(value);}}; });
    unsubscribe = page.cdp.onEvent(({method, params = {}}) => {
      if (method === 'CDP.disconnected') settle({error:'验证页已关闭，任务已暂停'});
      if (method === 'Network.requestWillBeSent') {
        // Redirects reuse request IDs. Remove any match from the earlier hop.
        requests.delete(params.requestId);
        const request = params.request;
        if (request?.method !== 'POST' || request.url?.split('?')[0] !== ORIGIN + DETAIL_PATH) return;
        const candidate = detailIds(request.postData);
        if (candidate?.spu === ids.spu && candidate.co === ids.co) requests.set(params.requestId, null);
      }
      if (method === 'Network.responseReceived' && requests.has(params.requestId)) {
        const {url, status} = params.response;
        if (url?.split('?')[0] === ORIGIN + DETAIL_PATH) requests.set(params.requestId, status);
      }
      if(method==='Network.responseReceived'){
        try {
          const url=new URL(params.response.url);
          if(url.protocol==='https:' && url.hostname.includes('-verify.') && /captcha/i.test(url.hostname))
            providerRequests.add(params.requestId);
        } catch {}
      }
      if (method === 'Network.loadingFailed') { requests.delete(params.requestId); providerRequests.delete(params.requestId); }
      if (method === 'Network.loadingFinished') {
        if(providerRequests.delete(params.requestId))page.cdp.send('Network.getResponseBody',{requestId:params.requestId}).then(raw=>{
          const text=raw.base64Encoded?Buffer.from(raw.body,'base64').toString('utf8'):raw.body;
          const value=JSON.parse(text)?.Result?.VerifyResult;
          if(typeof value==='boolean')latestVerdict={version:latestVerdict.version+1,passed:value};
        }).catch(()=>{});
        const status = requests.get(params.requestId);
        requests.delete(params.requestId);
        if (!(status >= 200 && status < 300)) return;
        page.cdp.send('Network.getResponseBody', {requestId:params.requestId}).then(raw => {
          const text = raw.base64Encoded ? Buffer.from(raw.body, 'base64').toString('utf8') : raw.body;
          const result = JSON.parse(text);
          if (result?.success === true && result.data && !Array.isArray(result.data) && typeof result.data === 'object') {
            settle({status, body:text});
          } else if(String(result?.code)==='10209998')riskCount++;
        }).catch(() => {});
      }
    });
    await page.cdp.send('Network.enable', {maxPostDataSize:8192});
    await page.cdp.send('Page.enable');
    await page.activate();
    checkStopped(session);
    const canAutomate=typeof session.runSliderAttempt==='function' && !!page.targetId;
    session.onVerification?.(canAutomate?'checking':'waiting');
    timer = setTimeout(() => settle({error:'等待聚水潭安全验证超时，任务已暂停'}), session.verificationTimeoutMs ?? 180000);
    interval = setInterval(() => { if (session.isCancelled?.()) settle({}); }, 250);
    if (!existingPage) {
      const url = ORIGIN + '/channel/goodsDetailNew/' + encodeURIComponent(ids.spu) + '?' + new URLSearchParams({itemCoId:ids.co});
      const navigation = await page.cdp.send('Page.navigate', {url}, 8000);
      if (navigation?.errorText) throw verificationRequired('聚水潭验证页加载失败，任务已暂停');
    }
    if(canAutomate){
      const isStopped=()=>!!session.isCancelled?.();
      let shown=false;
      autoTask=autoVerificationFlow({page,session,isDone:()=>done,isStopped,
        ...(typeof session.verificationSleep==='function'?{sleep:session.verificationSleep}:{}),
        hasChallenge:async()=>{
          const visible=await sliderVisible(page.cdp);
          if(visible&&!shown){shown=true;session.onVerification?.('automatic');}
          return visible;
        },
        refresh:()=>refreshSlider(page.cdp,{isDone:()=>done,isStopped}),
        runAttempt:()=>session.runSliderAttempt(page),verdict:()=>latestVerdict,risks:()=>riskCount,
        reload:()=>page.cdp.send('Page.reload',{},8000),
        recheckOriginal:async()=>{
          if(done||isStopped()||typeof retryOriginal!=='function')return;
          const response=await retryOriginal(page);
          if(done||isStopped()||!(response?.status>=200&&response.status<300))return;
          let data;try{data=JSON.parse(response.body);}catch{return;}
          if(data?.success===true && data.data && typeof data.data==='object' && !Array.isArray(data.data))
            settle({status:response.status,body:response.body});
        },
        onBlocked:async()=>{
          if(done||isStopped())return;
          try{await session.onVerificationFailure?.('blocked');}catch{}
          if(!done&&!isStopped())settle({error:'自动验证后仍被聚水潭拦截，任务已暂停'});
        },onUnconfirmed:async()=>{
          if(done||isStopped())return;
          try{await session.onVerificationFailure?.('unconfirmed');}catch{}
          if(!done&&!isStopped())settle({error:'验证状态暂无法确认，已保留详情页，任务已暂停'});
        }
      }).catch(async()=>{
        if(done||isStopped())return;
        try{await session.onVerificationFailure?.('unconfirmed');}catch{}
        if(!done&&!isStopped())settle({error:'自动验证过程异常，已保留详情页，任务已暂停'});
      });
    }
    const response = await completed;
    await autoTask;
    checkStopped(session);
    if (response.error) throw verificationRequired(response.error + '。请在比特窗口完成验证后重试');
    try { await page.close(); } catch {}
    return response;
  } catch (error) {
    checkStopped(session);
    if (error.code === '10209998') throw error;
    throw verificationRequired('无法连接聚水潭验证页，任务已暂停。请在比特窗口完成验证后重试');
  } finally {
    clearTimeout(timer);
    clearInterval(interval);
    unsubscribe?.();
    page?.cdp.close();
  }
}
