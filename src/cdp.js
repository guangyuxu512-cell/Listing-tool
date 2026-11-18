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

export async function listTargets(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("比特窗口未打开");
  let response;
  try { response = await fetch("http://127.0.0.1:" + port + "/json/list", {signal:AbortSignal.timeout(8000)}); }
  catch { throw new Error("无法连接比特窗口"); }
  if (!response.ok) throw new Error("无法读取比特窗口");
  const targets = await response.json();
  if (!Array.isArray(targets)) throw new Error("比特窗口返回的数据无效");
  const pages = targets.filter((target) => {
    try { return target.type === "page" && new URL(target.url).origin === "https://gyl.scm121.com"; }
    catch { return false; }
  });
  pages.sort((a, b) => Number(b.url.includes("/myGoods/alreadyReleaseGoods")) - Number(a.url.includes("/myGoods/alreadyReleaseGoods")));
  return pages;
}
