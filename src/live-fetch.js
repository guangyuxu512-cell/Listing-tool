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
  "/api/goods/goods/goItemShelvesTemplate/queryConfigTemplateListV2",
  "/api/goods/shelves/itemSpuShelves/queryShelvesProgres"
]);
const LIVE_POST_PATHS = new Set([
  "/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList",
  DETAIL_PATH,
  "/api/goods/goChannelGoodsDouyin/queryPlatformData",
  "/api/goods/oss/imageToOss",
  "/api/goods/oss/imageResize",
  "/api/goods/goods/goGoodsDouyin/categoryForecastDyWithNameAndMainImageV2",
  "/api/goods/shelvesTemplate/matchShelvesCateTemplateByCategory",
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
  if (input.expectedDetailPath && location.pathname !== input.expectedDetailPath)
    return {beforeRequest:"商品验证页已切换"};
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

async function recoverVerification(session, verification, body, existingPage = null, verificationAuth = null) {
  if (verification.blocked) throw verificationRequired(verification.blocked);
  if (verification.used && !verification.confirmed) {
    verification.blocked = '聚水潭再次要求安全验证，任务已暂停。请在比特打开商品详情，完成验证后重试';
    throw verificationRequired(verification.blocked);
  }
  verification.used = true;
  verification.confirmed = null;
  verification.waiting = (async () => {
    try {
      const response = await waitForVerifiedDetail(session, body, {existingPage,
        onStatus:state=>session.onVerification(state,verificationAuth),retryOriginal:async page=>{
        const ids=detailIds(body);if(!ids)return null;
        checkStopped(session);
        const context=Object.create(session);context.cdp=page.cdp;
        const token=await currentToken(context);
        const input={path:DETAIL_PATH,method:'POST',token,version:session.env?.version||'',body,timeout:18000,
          expectedDetailPath:'/channel/goodsDetailNew/'+encodeURIComponent(ids.spu)};
        const result=await page.cdp.evaluate('('+fetchInPage.toString()+')('+JSON.stringify(input)+')',23000);
        checkStopped(session);
        return result;
      }});
      await currentToken(session);
      checkStopped(session);
      if (verification.blocked) throw verificationRequired(verification.blocked);
      verification.confirmed = {request:body, response, expiresAt:Date.now() + 60000};
      session.onVerification('resolved',verificationAuth);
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
    // The page can be showing a challenge even when initialization fails.
    // Preserve it until a product read has actually been confirmed.
    page.cdp.close();throw error;
  }
}

// A challenge can be mounted just after the detail request returns. Only a
// visible challenge enters the verification flow; a bare error is not proof.
async function waitForSlider(session, page) {
  const sleep=session.challengeDetectionSleep || (ms=>new Promise(resolve=>setTimeout(resolve,ms)));
  for(let i=0;i<9;i++){
    checkStopped(session);
    if(await sliderVisible(page.cdp))return true;
    if(i<8)await sleep(250);
  }
  return false;
}

async function fetchFromSession(session, verification, target, method, options, isDetail, existingPage=null,
  onPageOwned=()=>{}, recoverySession=session, onAuth=()=>{}) {
  if (verification.blocked) throw verificationRequired(verification.blocked);
  if (verification.waiting) await verification.waiting;
  if (isDetail) checkStopped(session);
  let token = await currentToken(session);
  if (verification.waiting) {
    await verification.waiting;
    token = await currentToken(session);
  }
  const verificationAuth={accountKey:session.account.key,token};
  onAuth(verificationAuth);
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
  if(existingPage)onPageOwned();
  return recoverVerification(recoverySession, verification, options.body,existingPage,verificationAuth);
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
  let observedAuth=null;
  const rememberAuth=value=>{observedAuth=value;};
  const send = () => fetchFromSession(session, verification, target, method, options, isDetail,null,()=>{},session,rememberAuth);
  if (!isDetail) return send();
  // Permit one product-detail read at a time. Other products cannot inherit a
  // successful confirmation while the first product is waiting for the user.
  const sendDetail=async()=>{
    let saved=session.productDetailContext,stale=null,candidate=null,response;
    let needsCurrentPage=false,verified=false,ownedByVerification=false;
    const validDetail=data=>data?.success===true && data.data && typeof data.data==='object' && !Array.isArray(data.data);
    try {
      if(saved){
        try {response=await fetchFromSession(saved.context,verification,target,method,options,true,null,()=>{},session,rememberAuth);}
        catch(error){
          session.productDetailContext=null;stale=saved;saved=null;
          if(error?.code!=='LIVE_CONTEXT')throw error;
        }
        if(saved){
          let data;try{data=await response.clone().json();}catch{
            session.productDetailContext=null;stale=saved;return response;
          }
          if(validDetail(data))return response;
          // Do not close an unconfirmed page. If this is the specific error,
          // retry using the current product, never the previous product page.
          session.productDetailContext=null;stale=saved;
          if(String(data?.code||'')!=='1020200')return response;
          needsCurrentPage=true;
        }
      }
      if(!needsCurrentPage){
        response=await send();
        let data;try{data=await response.clone().json();}catch{return response;}
        if(String(data?.code||'')!=='1020200'){verified=!!validDetail(data);return response;}
      }
      candidate=await detailContext(session,options.body,options.signal);
      if(!candidate)return response;
      const retried=await fetchFromSession(candidate.context,verification,target,method,options,true,candidate.page,
        ()=>{ownedByVerification=true;},session,rememberAuth);
      let result;try{result=await retried.json();}catch{}
      if(validDetail(result)){
        // A verification flow already closed the page after matching the exact
        // product. Do not cache that closed page as a reusable context.
        if(!ownedByVerification){session.productDetailContext=candidate;candidate=null;}
        verified=true;return retried;
      }
      // Some accounts return 1020200 even while the detail page visibly asks
      // for a slider. Only a real challenge, not the code alone, starts it.
      if(String(result?.code)==='1020200' && typeof session.onVerification==='function' &&
          ((typeof session.runSliderAttempt==='function' && candidate.page.targetId) ||
            await waitForSlider(session,candidate.page))) {
        checkStopped(session);
        ownedByVerification=true;
        const confirmed=await recoverVerification(session,verification,options.body,candidate.page,observedAuth);
        verified=true;return confirmed;
      }
      return retried;
    } finally {
      // A failed or unconfirmed page stays open for inspection. Releasing the
      // CDP connection does not close the browser tab.
      if(candidate)candidate.page.cdp.close();
      if(stale){
        if(verified)try{await stale.page.close();}catch{}
        stale.page.cdp.close();
      }
    }
  };
  const result = (session.detailQueue ?? Promise.resolve()).then(sendDetail);
  session.detailQueue = result.then(() => {}, () => {});
  return result;
}

