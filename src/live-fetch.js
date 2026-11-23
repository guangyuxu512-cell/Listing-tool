import {createHash} from "node:crypto";
import {DETAIL_PATH, detailIds, checkStopped, verificationRequired, waitForVerifiedDetail} from './verification-wait.js';
import {sliderVisible} from './verification-auto.js';

// Only the endpoints used by this app may be sent through the signed-in page.
const LIVE_GET_PATHS = new Set([
  "/api/company/shop/queryUserAuthShops",
  "/api/goods/goods/goGoodsDouyin/queryBaseData",
  "/api/goods/goods/goGoodsDouyin/queryFreightTemplateList",
  "/api/goods/shelves/douDianShelves/getCateProperty",
  "/api/goods/shelves/douDianShelves/getCategory",
  "/api/goods/shelves/mxStoresInformation/selectStoresInfo",
  "/api/goods/goods/goGoodsDouyin/queryBrandList",
  "/api/goods/goods/goGoodsDouyin/queryProductUpdateRule",
  "/api/goods/goods/goGoodsDouyin/queryComponentTemplateList",
  "/api/goods/shelves/itemSpuShelves/queryShelvesProgres"
]);
const LIVE_POST_PATHS = new Set([
  "/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList",
  DETAIL_PATH,
  "/api/goods/goChannelGoodsDouyin/queryPlatformData",
  "/api/goods/oss/imageToOss",
  "/api/goods/oss/imageResize",
  "/api/goods/goods/goGoodsDouyin/categoryForecastDyWithNameAndMainImageV2",
  "/api/goods/goods/goShelvesBatch/listV2",
  "/api/goods/goods/goShelvesBatch/asyncLoadGoodsAndShopInfo",
  "/api/goods/goChannelGoodsDouyin/upsertPlatformData",
  "/api/goods/supplier/shelves/singleShelvesDouDian"
]);
const LIVE_WRITE_PATHS = new Set([
  "/api/goods/goChannelGoodsDouyin/upsertPlatformData",
  "/api/goods/supplier/shelves/singleShelvesDouDian"
]);
const LIVE_LONG_POST_PATHS = new Set([...LIVE_WRITE_PATHS,
  "/api/goods/oss/imageToOss", "/api/goods/oss/imageResize"]);

function sessionError(message, code = "LIVE_CONTEXT") {
  const error = new Error(message); error.code = code; error.beforeRequest = true; return error;
}

async function fetchInPage(input) {
  if (location.origin !== "https://gyl.scm121.com") return {beforeRequest:"聚水潭页面已切换，请重新打开分销商品页"};
  const gwfp = localStorage.getItem("gwfp") || "";
  if (!gwfp) return {beforeRequest:"聚水潭登录状态不可用，请在当前窗口登录"};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeout);
  try {
    const headers = {"Accept":"application/json, text/plain, */*", "Authorization":input.token, gwfp,
      appCode:"gyl.scm121.com", Source:"CHANNEL", "App-Version":window.__APP_VERSION__ || input.version || "CHANNEL_20261113203251"};
    if (input.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(input.path, {method:input.method, headers, body:input.body,
      credentials:"include", redirect:"error", signal:controller.signal});
    return {status:response.status, body:await response.text()};
  } catch { return {failed:true}; }
  finally { clearTimeout(timer); }
}

export function identity(token) {
  try {
    const jwt = token.replace(/^Bearer\s+/i, "");
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    if ([payload.coId, payload.uid].some((value) => typeof value === "number" && !Number.isSafeInteger(value))) throw new Error("unsafe id");
    const co = String(payload.coId || ""), uid = String(payload.uid || "");
    if (!co || !uid) throw new Error("missing");
    return {key:createHash("sha256").update(co + "\n" + uid).digest("hex"),
      companyKey:createHash("sha256").update(co).digest("hex"), expires:typeof payload.exp === "number" ? payload.exp : null};
  } catch { const error = new Error("无法识别聚水潭登录账号，请在当前窗口重新登录"); error.code="AUTH"; throw error; }
}

async function currentToken(session) {
  let cookies;
  try { cookies = await session.cdp.send("Network.getCookies", {urls:["https://gyl.scm121.com"]}); }
  catch { throw sessionError("比特窗口连接已断开，请重新打开窗口"); }
  const tokens = [...new Set((cookies.cookies || []).filter(cookie => cookie.name === "DISTRYBUTION_TOKEN")
    .map(cookie => cookie.value).filter(Boolean))];
  if (tokens.length !== 1) throw sessionError("聚水潭登录已失效或存在多个登录状态，请重新读取登录", "AUTH");
  let account;
  try { account = identity(tokens[0]); }
  catch { throw sessionError("无法识别聚水潭登录账号，请重新读取登录", "AUTH"); }
  if (account.key !== session.account.key) throw sessionError("聚水潭账号已切换，请重新读取登录", "AUTH");
  return tokens[0];
}

function browserResponse({status,body}) {
  return {ok:status >= 200 && status < 300, status, json:async () => JSON.parse(body),
    clone:()=>browserResponse({status,body})};
}

function needsVerification(body) {
  if (!body?.includes('10209998')) return false;
  try { return String(JSON.parse(body)?.code) === '10209998'; }
  catch { return false; }
}

async function recoverVerification(session, verification, body, existingPage = null) {
  if (verification.blocked) throw verificationRequired(verification.blocked);
  if (verification.used && !verification.confirmed) {
    verification.blocked = '聚水潭再次要求安全验证，任务已暂停。请在比特打开商品详情，完成验证后重试';
    throw verificationRequired(verification.blocked);
  }
  verification.used = true;
  verification.confirmed = null;
  verification.waiting = (async () => {
    try {
      const response = await waitForVerifiedDetail(session, body, {existingPage});
      await currentToken(session);
      checkStopped(session);
      if (verification.blocked) throw verificationRequired(verification.blocked);
      verification.confirmed = {request:body, response, expiresAt:Date.now() + 60000};
      session.onVerification('resolved');
      return browserResponse(response);
    } catch (error) {
      if (error.code !== 'STOPPED') verification.blocked ??= error.message;
      throw error;
    }
  })();
  try { return await verification.waiting; }
  finally { verification.waiting = null; }
}

async function detailContext(session, body, signal) {
  const ids=detailIds(body);
  if(!ids || typeof session.openVerificationPage!=='function')return null;
  checkStopped(session);
  const page=await session.openVerificationPage();
  try {
    const url='https://gyl.scm121.com/channel/goodsDetailNew/'+encodeURIComponent(ids.spu)+'?'+new URLSearchParams({itemCoId:ids.co});
    const navigation=await page.cdp.send('Page.navigate',{url},8000);
    if(navigation?.errorText)throw sessionError('聚水潭商品详情页打开失败');
    const sleep=session.detailContextSleep || (ms=>new Promise(resolve=>setTimeout(resolve,ms)));
    // Let the first-party page initialize its own session before sending the
    // exact same read from that page. No verification is operated here.
    for(let i=0;i<10;i++){
      checkStopped(session);
      if(signal?.aborted)throw sessionError('请求已取消','STOPPED');
      await sleep(500);
    }
    const ready=await page.cdp.evaluate("({origin:location.origin,path:location.pathname,ready:document.readyState,gwfp:!!localStorage.getItem('gwfp')})");
    if(ready?.origin!=='https://gyl.scm121.com'||ready.path!=='/channel/goodsDetailNew/'+ids.spu||!ready.gwfp)
      throw sessionError('聚水潭商品详情页尚未准备好');
    const context=Object.create(session);context.cdp=page.cdp;
    return {page,context};
  } catch(error) {
    try{await page.close();}catch{}page.cdp.close();throw error;
  }
}

async function discardDetailContext(session) {
  const saved=session.productDetailContext;session.productDetailContext=null;
  if(!saved)return;
  try{await saved.page.close();}catch{}saved.page.cdp.close();
}

async function fetchFromSession(session, verification, target, method, options, isDetail) {
  if (verification.blocked) throw verificationRequired(verification.blocked);
  if (verification.waiting) await verification.waiting;
  if (isDetail) checkStopped(session);
  let token = await currentToken(session);
  if (verification.waiting) {
    await verification.waiting;
    token = await currentToken(session);
  }
  if (verification.blocked) throw verificationRequired(verification.blocked);
  const confirmed = verification.confirmed;
  if (isDetail && !target.search && confirmed?.request === options.body && confirmed.expiresAt > Date.now()) {
    return browserResponse(confirmed.response);
  }
  const timeout = LIVE_LONG_POST_PATHS.has(target.pathname) ? 90000 : 18000;
  const input = {path:target.pathname + target.search, method, token,
    version:session.env?.version || "", body:options.body, timeout};
  const result = await session.cdp.evaluate("(" + fetchInPage.toString() + ")(" + JSON.stringify(input) + ")", timeout + 5000);
  if (result?.beforeRequest) throw sessionError(result.beforeRequest);
  if (!result || result.failed || !Number.isInteger(result.status)) throw new Error("聚水潭请求失败");
  if (!needsVerification(result.body)) return browserResponse(result);

  if (!isDetail || typeof session.onVerification !== 'function' || typeof session.openVerificationPage !== 'function') {
    verification.blocked ??= verificationRequired().message;
    return browserResponse(result);
  }
  return recoverVerification(session, verification, options.body);
}

export async function liveBrowserFetch(session, url, options = {}) {
  let target;
  try { target = new URL(url); } catch { throw sessionError("聚水潭请求地址无效"); }
  const method = String(options.method || "GET").toUpperCase();
  const allowed = method === "GET" ? LIVE_GET_PATHS : method === "POST" ? LIVE_POST_PATHS : null;
  if (target.origin !== "https://gyl.scm121.com" || !allowed?.has(target.pathname) || target.username || target.password || target.hash)
    throw sessionError("不支持的聚水潭请求");
  if (options.signal?.aborted) throw sessionError("请求已取消");
  const verification = session.verification ??= {};
  const isDetail = target.pathname === DETAIL_PATH && method === 'POST';
  const send = () => fetchFromSession(session, verification, target, method, options, isDetail);
  if (!isDetail) return send();
  // Permit one product-detail read at a time. Other products cannot inherit a
  // successful confirmation while the first product is waiting for the user.
  const sendDetail=async()=>{
    let saved=session.productDetailContext,response;
    if(saved){
      try {response=await fetchFromSession(saved.context,verification,target,method,options,true);}
      catch(error){
        if(error?.code!=='LIVE_CONTEXT')throw error;
        await discardDetailContext(session);saved=null;
      }
      if(saved)return response;
    }
    response=await send();
    let data;try{data=await response.json();}catch{return response;}
    if(data?.success===true || String(data?.code||'')!=='1020200')return response;
    const candidate=await detailContext(session,options.body,options.signal);
    if(!candidate)return response;
    let ownedByVerification=false;
    try {
      const retried=await fetchFromSession(candidate.context,verification,target,method,options,true);
      let result;try{result=await retried.json();}catch{}
      if(result?.success===true){session.productDetailContext=candidate;return retried;}
      // Some accounts return 1020200 even while the detail page visibly asks
      // for a slider. Only a real challenge, not the code alone, starts it.
      if(String(result?.code)==='1020200' && typeof session.onVerification==='function' &&
          await sliderVisible(candidate.page.cdp)) {
        checkStopped(session);
        ownedByVerification=true;
        return await recoverVerification(session,verification,options.body,candidate.page);
      }
      try{await candidate.page.close();}catch{}candidate.page.cdp.close();return retried;
    } catch(error) {
      if(!ownedByVerification){try{await candidate.page.close();}catch{}candidate.page.cdp.close();}
      throw error;
    }
  };
  const result = (session.detailQueue ?? Promise.resolve()).then(sendDetail);
  session.detailQueue = result.then(() => {}, () => {});
  return result;
}

