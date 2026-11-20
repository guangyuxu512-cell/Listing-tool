import {identity, liveBrowserFetch} from "./live-fetch.js";
import {CdpConnection, listTargets} from "./cdp.js";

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
  constructor(cdp, token, env, account, port) {
    this.cdp = cdp;
    this.token = token;
    this.env = env;
    this.account = account;
    this.port = port;
  }

  static async open(port) {
    const pages = await listTargets(port);
    if (!pages.length) throw new Error("请在该比特窗口打开聚水潭分销商品页");
    const cdp = await CdpConnection.connect(pages[0].webSocketDebuggerUrl, port);
    try {
      const cookies = await cdp.send("Network.getCookies", {urls:["https://gyl.scm121.com"]});
      const tokens = [...new Set((cookies.cookies || []).filter((cookie) => cookie.name === "DISTRYBUTION_TOKEN")
        .map((cookie) => cookie.value).filter(Boolean))];
      if (!tokens.length) { const error = new Error("未找到聚水潭登录状态，请在该窗口登录"); error.code="AUTH"; throw error; }
      if (tokens.length > 1) { const error = new Error("发现多个不同的聚水潭登录状态，请核对当前窗口"); error.code="AUTH"; throw error; }
      const token = tokens[0];
      const env = await cdp.evaluate("(() => ({origin:location.origin,gwfp:localStorage.getItem('gwfp')||'',version:window.__APP_VERSION__||''}))()");
      if (env?.origin !== "https://gyl.scm121.com" || !env.gwfp) throw new Error("聚水潭页面尚未准备好，请刷新分销商品页");
      return new VendorSession(cdp, token, env, identity(token), port);
    } catch (error) { cdp.close(); throw error; }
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
    if(!saved){this.cdp.close();return;}
    Promise.resolve().then(()=>saved.page.close()).catch(()=>{}).finally(()=>{saved.page.cdp.close();this.cdp.close();});
  }
}
