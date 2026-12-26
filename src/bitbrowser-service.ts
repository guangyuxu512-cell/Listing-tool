import { BitBrowser } from 'bitbrowser'
import { bitError } from './bit-errors.js'

type BitBrowserGroup = { id: string; name: string }
type BitBrowserWindow = { id: string; name: string; seq: number | null; groupId: string | null; groupName: string | null }

// Send display fields only. Browser secrets, ports and proxy settings stay in the main process.
export function profileOption(item: BitBrowserWindow, running: boolean) {
  const {id, name, seq, groupId, groupName} = item
  return {id, name, seq, running, groupId, groupName}
}

export type BitBrowserConnection = { port: number; token: string | null }
type GroupResponse = { success?: boolean; msg?: string; data?: { list?: unknown; totalNum?: unknown } }

/** The SDK only talks to the local BitBrowser service. Credentials never reach the renderer. */
export class BitBrowserService {
  private cachedPorts: { value: Record<string, number>; expires: number } | null = null
  private pendingPorts: { generation: number; promise: Promise<Record<string, number>> } | null = null
  private portsGeneration = 0
  constructor(private readonly getConnection: () => BitBrowserConnection = () => ({ port: 54345, token: null })) {}

  async listWindows(): Promise<BitBrowserWindow[]> {
    const client = this.client()
    const windows: BitBrowserWindow[] = []
    for (let page = 0; page < 1000; page += 1) {
      const result = await this.request(() => client.browser.list({ page, pageSize: 100 }), true)
      if (!result.success || !result.data || !Array.isArray(result.data.list)) throw bitError({ msg: result.msg })
      for (const item of result.data.list) {
        if (typeof item.id !== 'string' || !item.id.trim()) continue
        windows.push({ id: item.id, name: typeof item.name === 'string' ? item.name : '', seq: typeof item.seq === 'number' ? item.seq : null,
          groupId: typeof item.groupId === 'string' && item.groupId.trim() ? item.groupId.trim() : null,
          groupName: typeof item.groupName === 'string' && item.groupName.trim() ? item.groupName.trim() : null })
      }
      if (result.data.list.length < 100) return windows
    }
    throw new Error('比特窗口数量过多')
  }

  async listGroups(): Promise<BitBrowserGroup[]> {
    const client = this.client()
    const groups = new Map<string, BitBrowserGroup>()
    let received = 0
    for (let page = 0; page < 1000; page += 1) {
      const result = await this.request(() => client.getClient()
        .post<GroupResponse>('/group/list', { page, pageSize: 100, all: true }).then((response) => response.data), true)
      if (!result || !result.success || !result.data || !Array.isArray(result.data.list)) throw bitError({ msg: result?.msg })
      const list = result.data.list as Array<{ id?: unknown; groupName?: unknown }>
      for (const item of list) {
        if (!item || typeof item.id !== 'string' || !item.id.trim()) continue
        const id = item.id.trim()
        const name = typeof item.groupName === 'string' && item.groupName.trim() ? item.groupName.trim() : id
        groups.set(id, { id, name })
      }
      received += list.length
      const total = typeof result.data.totalNum === 'number' && Number.isInteger(result.data.totalNum) && result.data.totalNum >= 0
        ? result.data.totalNum : null
      if (total !== null && received >= total) return [...groups.values()]
      if (list.length === 0) {
        if (total !== null && received < total) throw new Error('比特分组列表不完整')
        return [...groups.values()]
      }
      if (total === null && list.length < 100) return [...groups.values()]
    }
    throw new Error('比特分组数量过多')
  }

  async ports(): Promise<Record<string, number>> {
    if (this.cachedPorts && this.cachedPorts.expires > Date.now()) return this.cachedPorts.value
    if (this.pendingPorts?.generation === this.portsGeneration) return this.pendingPorts.promise
    const generation = this.portsGeneration
    const promise = this.readPorts().then((value) => {
      if (generation === this.portsGeneration) this.cachedPorts = { value, expires: Date.now() + 1000 }
      return value
    }).finally(() => {
      if (this.pendingPorts?.promise === promise) this.pendingPorts = null
    })
    this.pendingPorts = { generation, promise }
    return promise
  }

  resetCache(): void {
    this.cachedPorts = null
    this.portsGeneration += 1
  }

  private async readPorts(): Promise<Record<string, number>> {
    const client = this.client()
    const result = await this.request(() => client.browser.getPorts(), true)
    if (!result.success || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
      throw bitError({ msg: result.msg })
    }
    const ports: Record<string, number> = Object.create(null) as Record<string, number>
    for (const [id, value] of Object.entries(result.data)) {
      const port = Number(value)
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) ports[id] = port
    }
    return ports
  }

  async open(id: string, startUrl: string): Promise<number> {
    const client = this.client(60_000)
    this.resetCache()
    const result = await this.request(() => client.browser.open({
      id, queue: true, ignoreDefaultUrls: true, newPageUrl: startUrl,
    })).finally(() => this.resetCache())
    if (result.success === false) {
      throw Object.assign(new Error(result.msg || '比特拒绝启动窗口'), { code: 'BIT_OPEN_REJECTED' })
    }
    if (!result.success || !result.data) throw new Error(result.msg || '打开比特窗口结果无法确认')
    const address = result.data.http || result.data.ws
    if (typeof address !== 'string' || !address) throw new Error('比特窗口调试地址无效')
    let url: URL
    try {
      url = new URL(address.includes('://') ? address : 'http://' + address)
    } catch {
      throw new Error('比特窗口调试地址无效')
    }
    const port = Number(url.port)
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !['http:', 'ws:'].includes(url.protocol) || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error('比特窗口调试地址无效')
    }
    return port
  }

  async close(id: string): Promise<void> {
    const client = this.client()
    this.resetCache()
    const result = await this.request(() => client.browser.close(id)).finally(() => this.resetCache())
    if (!result.success) throw new Error(result.msg || '关闭比特窗口失败')
  }

  private client(timeout = 8_000): BitBrowser {
    const { port, token } = this.getConnection()
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('比特 API 端口无效')
    const client = new BitBrowser('http://127.0.0.1:' + port)
    const http = client.getClient()
    http.defaults.proxy = false
    http.defaults.timeout = timeout
    http.defaults.maxRedirects = 0
    if (token) http.defaults.headers.common['x-api-key'] = token
    return client
  }

  private async request<T>(operation: () => Promise<T>, retryRead = false): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await operation()
      } catch (error) {
        const problem = bitError(error)
        if (retryRead && attempt === 0 && problem.code === 'BIT_TRANSIENT') {
          await new Promise((resolve) => setTimeout(resolve, 350))
          continue
        }
        throw problem
      }
    }
  }
}
