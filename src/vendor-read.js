import {createHash} from "node:crypto";

export async function fetchInPage(input) {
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

export async function readSessionState(cdp) {
  const cookies = await cdp.send("Network.getCookies", {urls:["https://gyl.scm121.com"]});
  const tokens = [...new Set((cookies.cookies || []).filter((cookie) => cookie.name === "DISTRYBUTION_TOKEN")
    .map((cookie) => cookie.value).filter(Boolean))];
  if (!tokens.length) { const error = new Error("未找到聚水潭登录状态，请在该窗口登录"); error.code="AUTH"; throw error; }
  if (tokens.length > 1) { const error = new Error("发现多个不同的聚水潭登录状态，请核对当前窗口"); error.code="AUTH"; throw error; }
  const token = tokens[0];
  const env = await cdp.evaluate("(() => ({origin:location.origin,gwfp:localStorage.getItem('gwfp')||'',version:window.__APP_VERSION__||''}))()");
  return {token, env, account: identity(token)};
}
