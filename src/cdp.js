import WebSocket from "ws";

export class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    socket.on("message", (chunk) => {
      let message;
      try { message = JSON.parse(String(chunk)); } catch { return; }
      if (!message.id) {
        for (const listener of this.listeners) { try { listener(message); } catch {} }
        return;
      }
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error("浏览器调试请求失败"));
      else item.resolve(message.result || {});
    });
    const fail = () => {
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error("浏览器连接已断开"));
      }
      this.pending.clear();
      for (const listener of this.listeners) { try { listener({method:'CDP.disconnected'}); } catch {} }
    };
    socket.on("close", fail);
    socket.on("error", fail);
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  static async connect(address, expectedPort) {
    let url;
    try { url = new URL(address); } catch { throw new Error("浏览器调试地址无效"); }
    if (url.protocol !== "ws:" || !["127.0.0.1", "localhost"].includes(url.hostname) || Number(url.port) !== expectedPort) {
      throw new Error("浏览器调试地址无效");
    }
    const socket = new WebSocket(url.href, {handshakeTimeout: 8000, perMessageDeflate: false});
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error("无法连接比特窗口")));
    });
    return new CdpConnection(socket);
  }

  send(method, params = {}, timeout = 20000) {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("浏览器连接已断开"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("浏览器请求超时")); }, timeout);
      this.pending.set(id, {resolve, reject, timer});
      this.socket.send(JSON.stringify({id, method, params}), (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("浏览器请求发送失败"));
      });
    });
  }

  async evaluate(expression, timeout = 20000) {
    const result = await this.send("Runtime.evaluate", {expression, awaitPromise:true, returnByValue:true}, timeout);
    if (result.exceptionDetails || result.result?.subtype === "error") throw new Error("聚水潭页面执行失败");
    return result.result?.value;
  }

  close() { this.socket.close(); }
}

export async function listAllTargets(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("比特窗口未打开");
  let response;
  try { response = await fetch("http://127.0.0.1:" + port + "/json/list", {signal:AbortSignal.timeout(8000)}); }
  catch { throw new Error("无法连接比特窗口"); }
  if (!response.ok) throw new Error("无法读取比特窗口");
  const targets = await response.json();
  if (!Array.isArray(targets)) throw new Error("比特窗口返回的数据无效");
  return targets.filter((target) => target.type === "page");
}

export async function listTargets(port) {
  const pages = (await listAllTargets(port)).filter((target) => {
    try { return new URL(target.url).origin === "https://gyl.scm121.com"; }
    catch { return false; }
  });
  pages.sort((a, b) => Number(b.url.includes("/myGoods/alreadyReleaseGoods")) - Number(a.url.includes("/myGoods/alreadyReleaseGoods")));
  return pages;
}

// Create a temporary page in the window through the browser-level target
// API, so a session can run without a resident channel page. The caller
// owns the returned targetId and closes it with Target.closeTarget.
export async function createTargetPage(port, url, {connect = CdpConnection.connect,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("比特窗口未打开");
  let version;
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/json/version", {signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw new Error("无法读取比特窗口");
    version = await response.json();
  } catch { throw new Error("无法连接比特窗口"); }
  const browser = await connect(version.webSocketDebuggerUrl, port);
  let targetId;
  try {
    const created = await browser.send("Target.createTarget", {url, background:true}, 10000);
    targetId = created?.targetId;
    if (!targetId) throw new Error("无法打开聚水潭页面");
    for (let attempt = 0; attempt < 25; attempt++) {
      const page = (await listAllTargets(port)).find(item => item.id === targetId);
      if (page?.webSocketDebuggerUrl) {
        const cdp = await connect(page.webSocketDebuggerUrl, port);
        return {cdp, targetId, page};
      }
      await sleep(200);
    }
    throw new Error("无法连接聚水潭页面");
  } catch (error) {
    if (targetId) { try { await browser.send("Target.closeTarget", {targetId}, 3000); } catch {} }
    throw error;
  } finally { browser.close(); }
}
