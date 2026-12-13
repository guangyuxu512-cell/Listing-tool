import {identity, liveBrowserFetch} from "./live-fetch.js";
import {CdpConnection, listTargets, createTargetPage} from "./cdp.js";

import {CHANNEL_URL} from './login-window.js';

async function readSessionState(cdp) {
  const cookies = await cdp.send("Network.getCookies", {urls:["https://gyl.scm121.com"]});
  const tokens = [...new Set((cookies.cookies || []).filter((cookie) => cookie.name === "DISTRYBUTION_TOKEN")
    .map((cookie) => cookie.value).filter(Boolean))];
  if (!tokens.length) { const error = new Error("未找到聚水潭登录状态，请在该窗口登录"); error.code="AUTH"; throw error; }
  if (tokens.length > 1) { const error = new Error("发现多个不同的聚水潭登录状态，请核对当前窗口"); error.code="AUTH"; throw error; }
  const token = tokens[0];
  const env = await cdp.evaluate("(() => ({origin:location.origin,gwfp:localStorage.getItem('gwfp')||'',version:window.__APP_VERSION__||''}))()");
  return {token, env, account: identity(token)};
}

const ALLOWED_PATHS = new Set([
  "/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList",
  "/api/goods/goods/queryGoodsDetail",
  "/api/goods/goChannelGoodsDouyin/queryPlatformData"
]);
const ALLOWED_GET_PATHS = new Set(["/api/goods/goods/goGoodsDouyin/queryBaseData"]);

async function callInPage(input) {
  if (location.origin !== "https://gyl.scm121.com") return {error:"页面已切换"};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const isGet = input.method === "GET";
    const url = isGet ? input.path + "?" + new URLSearchParams(input.body).toString() : input.path;
    const response = await fetch(url, {
      method:isGet ? "GET" : "POST", credentials:"include", signal:controller.signal,
      headers:{
        "Content-Type":"application/json", "Accept":"application/json, text/plain, */*",
        "Authorization":input.authorization, "gwfp":input.gwfp,
        "appCode":"gyl.scm121.com", "Source":"CHANNEL", "App-Version":input.version
      },
      body:isGet ? undefined : JSON.stringify(input.body)
    });
    let data;
    try { data = await response.json(); } catch { return {status:response.status, error:"接口返回格式无效"}; }
    return {status:response.status, data};
  } catch (error) {
    return {error:error && error.name === "AbortError" ? "请求超时" : "请求失败"};
  } finally { clearTimeout(timer); }
}

export class VendorSession {
  constructor(cdp, token, env, account, port, createdTargetId = '') {
    this.cdp = cdp;
    this.token = token;
    this.env = env;
    this.account = account;
    this.port = port;
    this.createdTargetId = createdTargetId;
  }

  // Normal publishing runs on direct requests; the browser is opened only
  // for verification fallback. Attach to an existing channel page when one
  // is open, otherwise create a temporary page and close it with the
  // session, so no resident page is required or left behind.
  static async open(port, {listPages = listTargets, createPage = createTargetPage,existingOnly=false,
    connect = CdpConnection.connect, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
    const pages = await listPages(port);
    // Recovery owns its login tab. A status read must never start a second
    // page or inspect an uninitialised document while it is navigating.
    if(existingOnly&&!pages.length)throw new Error('请在该比特窗口打开聚水潭分销商品页');
    if (pages.length) {
      const cdp = await connect(pages[0].webSocketDebuggerUrl, port);
      try {
        if(existingOnly&&!await cdp.evaluate("location.origin==='https://gyl.scm121.com' && document.readyState!=='loading'").catch(()=>false))
          throw new Error('聚水潭页面尚未准备好');
        const {token, env, account} = await readSessionState(cdp);
        if (env?.origin !== "https://gyl.scm121.com" || !env.gwfp) throw new Error("聚水潭页面尚未准备好，请刷新分销商品页");
        return new VendorSession(cdp, token, env, account, port);
      } catch (error) { cdp.close(); throw error; }
    }
    const created = await createPage(port, CHANNEL_URL, {connect, sleep});
    const cdp = created.cdp;
    try {
      // Let the first-party page initialize its own session (gwfp) before
      // reading it, mirroring the detail-context wait in live-fetch.js.
      let state = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          state = await readSessionState(cdp);
          if (state.env?.origin === "https://gyl.scm121.com" && state.env.gwfp) break;
        } catch (error) {
          if (error?.code !== 'AUTH') throw error;
          state = null;
          // A redirect to the login origin means no token will appear.
          let origin = '';
          try { origin = await cdp.evaluate("location.origin"); } catch {}
          if (origin === "https://account.scm121.com") throw error;
        }
        await sleep(500);
      }
      if (!state) { const error = new Error("未找到聚水潭登录状态，请在该窗口登录"); error.code="AUTH"; throw error; }
      if (state.env?.origin !== "https://gyl.scm121.com" || !state.env.gwfp)
        throw new Error("聚水潭页面尚未准备好，请刷新分销商品页");
      return new VendorSession(cdp, state.token, state.env, state.account, port, created.targetId);
    } catch (error) {
      try { await cdp.send('Target.closeTarget', {targetId: created.targetId}, 3000); } catch {}
      cdp.close();
      throw error;
    }
  }

  // Re-read the page's current token/gwfp (they may rotate when a slider is
  // solved) so the caller can persist them back to the direct credentials.
  async freshAuth() {
    const {token, env, account} = await readSessionState(this.cdp);
    if (env?.origin !== "https://gyl.scm121.com" || !env.gwfp) throw new Error("聚水潭页面尚未准备好，请刷新分销商品页");
    if (account.key !== this.account.key) {
      const error = new Error("聚水潭账号已切换，请重新读取登录"); error.code = "AUTH"; throw error;
    }
    this.token = token; this.env = env; this.account = account;
    return {token, gwfp: env.gwfp, version: env.version || '',
      accountKey: account.key, companyKey: account.companyKey};
  }

  async request(path, body, method = "POST") {
    if (!(method === "POST" ? ALLOWED_PATHS : ALLOWED_GET_PATHS).has(path)) throw new Error("不支持的聚水潭查询");
    const input = {path, body, method, authorization:this.token, gwfp:this.env.gwfp,
      version:this.env.version || "CHANNEL_20261113203251"};
    const expression = "(" + callInPage.toString() + ")(" + JSON.stringify(input) + ")";
    const result = await this.cdp.evaluate(expression, 25000);
    if (result?.error) throw new Error(result.error);
    if (result?.status === 401 || result?.status === 403) {
      const error = new Error("聚水潭登录状态或权限失效，请检查当前窗口"); error.code = "AUTH"; throw error;
    }
    if (result?.status !== 200 || !result?.data || typeof result.data !== "object") throw new Error("聚水潭接口请求失败");
    const data = result.data, code = String(data.code || "");
    if (code === "10209998") { const error = new Error("聚水潭要求安全验证，已暂停"); error.code = "RISK"; throw error; }
    if (data.success !== true) {
      const error = new Error("聚水潭接口未成功（" + (code || "未知") + "）"); error.code = "VENDOR"; throw error;
    }
    return data;
  }

  async fetch(url, options = {}) { return liveBrowserFetch(this, url, options); }

  async openVerificationPage() {
    const target = await this.cdp.send('Target.createTarget',{url:'about:blank',background:true});
    if(!target?.targetId)throw new Error('无法打开聚水潭验证页');
    try {
      let page;
      for(let attempt=0;attempt<10 && !page;attempt++){
        const response=await fetch('http://127.0.0.1:'+this.port+'/json/list',{signal:AbortSignal.timeout(5000)});
        const tabs=await response.json();
        page=Array.isArray(tabs)?tabs.find(item=>item.id===target.targetId && item.type==='page'):null;
        if(!page)await new Promise(resolve=>setTimeout(resolve,200));
      }
      if(!page?.webSocketDebuggerUrl)throw new Error('无法连接聚水潭验证页');
      const cdp=await CdpConnection.connect(page.webSocketDebuggerUrl,this.port);
      return {cdp,targetId:target.targetId,activate:()=>this.cdp.send('Target.activateTarget',{targetId:target.targetId},5000),
        close:()=>this.cdp.send('Target.closeTarget',{targetId:target.targetId},3000)};
    }catch(error){try{await this.cdp.send('Target.closeTarget',{targetId:target.targetId});}catch{}throw error;}
  }

  async post(path, body) { return this.request(path, body, "POST"); }

  async list(pageNum) {
    return this.post("/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList", {
      pageNum, pageSize:20, searchType:1, sort:"partnerSpu.SHELVES_TIME DESC, partnerSpu.ID ASC"
    });
  }

  async detail(itemSpuId, itemCoId) {
    const result = await this.post("/api/goods/goods/queryGoodsDetail", {itemSpuId, itemCoId});
    return result.data;
  }

  async douyinPlatform(itemSpuId, itemCoId) {
    const result = await this.post("/api/goods/goChannelGoodsDouyin/queryPlatformData", {
      itemSpuId, itemCoId, shelvesType:"DISTRIBUTION", originator:"CHANNEL"
    });
    return result.data;
  }

  async douyinSupplier(itemSpuId, itemCoId) {
    const result = await this.request("/api/goods/goods/goGoodsDouyin/queryBaseData", {
      itemSpuId, itemCoId, shelvesType:"DISTRIBUTION", originator:"CHANNEL"
    }, "GET");
    return result.data;
  }

  close() {
    this.token = ""; this.env = null;
    const saved=this.productDetailContext;this.productDetailContext=null;
    const createdTargetId=this.createdTargetId;this.createdTargetId='';
    const finish=async()=>{
      if(saved){try{await saved.page.close();}catch{} saved.page.cdp.close();}
      // A page this session created exists only for the fallback; close it
      // so the window is left without a resident channel page.
      if(createdTargetId){try{await this.cdp.send('Target.closeTarget',{targetId:createdTargetId},3000);}catch{}}
      this.cdp.close();
    };
    if(!saved&&!createdTargetId){this.cdp.close();return;}
    return finish();
  }
}
