// Adapted from Fraymus Ultimate admin/app/utils/agent_tools/mcp_client.ts (and the discovery cache in registry.ts) (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
/**
 * A small MCP client over Streamable HTTP (JSON-RPC by POST; replies as JSON or as text/event-stream; the
 * mcp-session-id header is kept for the session).
 *
 * Servers come from a config the owner controls. Only HTTP(S) servers: stdio servers are refused (they would run
 * inside this process's trust boundary; put them behind an HTTP bridge). Each server needs an `allow` list of the
 * tools that may be offered ("*" is refused); `readOnly` must be a subset of `allow`. Tools are offered as
 * mcp__<server>__<tool>, at most 24 per server; results are cut to 6,000 characters; discovery is cached for 60 s
 * (15 s when a server was down). A server that is down or answers badly is reported unavailable with the reason.
 * This module never decides approvals: `toolEffect` reports what the server declared, the gate decides.
 */

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const MAX_RESULT_CHARS = 6000
export const MAX_TOOLS_PER_SERVER = 24
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export const DISCOVERY_TTL_MS = 60_000
export const DISCOVERY_FAIL_TTL_MS = 15_000
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
const TOOL_RE = /^[A-Za-z0-9_.\-/]{1,128}$/

export function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n...[truncated ${text.length - max} characters]`
}

/**
 * Pure: validate a parsed config `{servers: {name: {url, allow, readOnly?, enabled?, timeoutMs?, headers?, description?}}}`.
 * Bad entries are dropped with a reason, never guessed at.
 */
export function parseMcpConfig(raw) {
  const problems = []
  const servers = {}
  const src = raw?.servers
  if (!src || typeof src !== 'object' || Array.isArray(src)) return { config: { servers }, problems: ['no "servers" object'] }
  for (const [name, v] of Object.entries(src)) {
    if (!NAME_RE.test(name)) {
      problems.push(`${name}: name must be letters, digits, _ or - (max 32)`)
      continue
    }
    if (v?.enabled === false) continue
    if (v?.command || v?.args || v?.transport === 'stdio') {
      problems.push(`${name}: stdio servers are not run by this system; put the server behind an HTTP bridge`)
      continue
    }
    let url
    try {
      url = new URL(String(v?.url ?? ''))
      if (!/^https?:$/.test(url.protocol)) throw new Error('scheme')
      if (url.username || url.password) throw new Error('credentials')
    } catch {
      problems.push(`${name}: "url" must be an http(s) URL without a user name or password`)
      continue
    }
    if (!Array.isArray(v?.allow) || v.allow.length === 0) {
      problems.push(`${name}: "allow" must list the tools the assistant may call`)
      continue
    }
    if (v.allow.includes('*')) {
      problems.push(`${name}: "allow" may not be "*"; list each tool`)
      continue
    }
    const badTool = v.allow.find((t) => typeof t !== 'string' || !TOOL_RE.test(t))
    if (badTool !== undefined) {
      problems.push(`${name}: "allow" has an invalid tool name ${JSON.stringify(badTool)}`)
      continue
    }
    const allow = [...new Set(v.allow)]
    if (v.readOnly !== undefined && !Array.isArray(v.readOnly)) {
      problems.push(`${name}: "readOnly" must be a list`)
      continue
    }
    const readOnly = [...new Set(v.readOnly ?? [])]
    const notAllowed = readOnly.filter((t) => !allow.includes(t))
    if (notAllowed.length) {
      problems.push(`${name}: "readOnly" must be a subset of "allow" (not allowed: ${notAllowed.join(', ')})`)
      continue
    }
    let headers
    if (v.headers !== undefined) {
      if (!v.headers || typeof v.headers !== 'object' || Object.values(v.headers).some((h) => typeof h !== 'string')) {
        problems.push(`${name}: "headers" must be an object of strings`)
        continue
      }
      headers = { ...v.headers }
    }
    servers[name] = {
      url: url.toString(),
      allow,
      readOnly,
      timeoutMs: Math.min(60_000, Math.max(500, Number(v?.timeoutMs) || 8000)),
      ...(headers ? { headers } : {}),
      ...(typeof v?.description === 'string' ? { description: v.description.slice(0, 200) } : {}),
    }
  }
  return { config: { servers }, problems }
}

export function qualifiedName(server, tool) {
  return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
}

/** Pure: the events of a text/event-stream body, each as {event, data} with multi-line data joined by "\n". */
export function parseSse(text) {
  const events = []
  let data = []
  let event = 'message'
  const flush = () => {
    if (data.length) events.push({ event, data: data.join('\n') })
    data = []
    event = 'message'
  }
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === '') {
      flush()
      continue
    }
    if (line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') data.push(value)
    else if (field === 'event') event = value
  }
  flush()
  return events
}

/** Pure: the JSON-RPC response with `id` out of a JSON or text/event-stream body. */
export function parseRpcBody(text, contentType, id) {
  const pick = (msg) => (Array.isArray(msg) ? msg.find((m) => m?.id === id) : msg?.id === id ? msg : undefined)
  if (String(contentType ?? '').includes('text/event-stream')) {
    for (const ev of parseSse(text)) {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        continue
      }
      const found = pick(msg)
      if (found) return found
    }
    throw new Error('no response in the event stream')
  }
  const msg = JSON.parse(text)
  const found = pick(msg)
  if (!found) throw new Error('response id does not match the request')
  return found
}

async function readCapped(res, cap) {
  if (!res.body?.getReader) return await res.text()
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > cap) {
      await reader.cancel().catch(() => {})
      throw new Error(`response larger than ${cap} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
}

/** One MCP session over Streamable HTTP. */
export class McpHttpSession {
  #nextId = 1
  #sessionId = null
  constructor(cfg, fetchImpl = globalThis.fetch) {
    this.cfg = cfg
    this.fetchImpl = fetchImpl
  }
  get sessionId() {
    return this.#sessionId
  }
  #headers() {
    return {
      ...(this.cfg.headers ?? {}),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      ...(this.#sessionId ? { 'mcp-session-id': this.#sessionId } : {}),
    }
  }
  #signal(signal) {
    const t = AbortSignal.timeout(this.cfg.timeoutMs ?? 8000)
    return signal ? AbortSignal.any([signal, t]) : t
  }
  async request(method, params, signal) {
    const id = this.#nextId++
    const r = await this.fetchImpl(this.cfg.url, {
      method: 'POST',
      headers: this.#headers(),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: this.#signal(signal),
      redirect: 'error',
    })
    const sid = r.headers.get('mcp-session-id')
    if (sid) this.#sessionId = sid
    if (!r.ok) {
      await r.body?.cancel?.().catch(() => {})
      throw new Error(`HTTP ${r.status}`)
    }
    const msg = parseRpcBody(await readCapped(r, MAX_RESPONSE_BYTES), r.headers.get('content-type'), id)
    if (msg.error) throw new Error(`${msg.error.message ?? 'error'} (${msg.error.code ?? '?'})`)
    return msg.result
  }
  async notify(method, signal) {
    try {
      const r = await this.fetchImpl(this.cfg.url, {
        method: 'POST',
        headers: this.#headers(),
        body: JSON.stringify({ jsonrpc: '2.0', method }),
        signal: this.#signal(signal),
        redirect: 'error',
      })
      await r.body?.cancel?.().catch(() => {})
    } catch {
      /* a notification has no answer to wait for */
    }
  }
  async initialize(signal) {
    const result = await this.request(
      'initialize',
      { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'omni-fraymus-os', version: '1' } },
      signal
    )
    await this.notify('notifications/initialized', signal)
    return result
  }
}

function reasonOf(err, cfg) {
  if (err?.name === 'TimeoutError' || /aborted|timeout/i.test(err?.message ?? '')) return `no answer within ${cfg.timeoutMs} ms`
  return String(err?.cause?.code ?? err?.message ?? err)
}

/**
 * Connect to every configured server, list its tools, keep the allowed ones. Never throws.
 * @returns {Promise<{servers: Array<{name: string, available: boolean, reason?: string, tools: string[], hidden?: number, ms: number}>,
 *   tools: Array<{server: string, name: string, qualified: string, description: string, inputSchema: object, readOnly: boolean}>}>}
 */
export async function discoverMcp(config, { fetchImpl, signal } = {}) {
  const results = await Promise.all(
    Object.entries(config.servers).map(async ([name, cfg]) => {
      const start = Date.now()
      try {
        const s = new McpHttpSession(cfg, fetchImpl)
        await s.initialize(signal)
        const listed = await s.request('tools/list', {}, signal)
        const all = Array.isArray(listed?.tools) ? listed.tools : []
        const allowedAll = all.filter((t) => cfg.allow.includes(t?.name))
        const allowed = allowedAll.slice(0, MAX_TOOLS_PER_SERVER)
        const tools = allowed.map((t) => ({
          server: name,
          name: t.name,
          qualified: qualifiedName(name, t.name),
          description: truncate(String(t.description ?? ''), 400),
          inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
          readOnly: (cfg.readOnly ?? []).includes(t.name),
        }))
        const status = { name, available: true, tools: tools.map((t) => t.name), hidden: all.length - allowed.length, ms: Date.now() - start }
        const notes = []
        const missing = cfg.allow.filter((a) => !all.some((t) => t?.name === a))
        if (missing.length) notes.push(`allowed but not offered by the server: ${missing.join(', ')}`)
        if (allowedAll.length > MAX_TOOLS_PER_SERVER) notes.push(`only the first ${MAX_TOOLS_PER_SERVER} allowed tools are offered`)
        if (notes.length) status.reason = notes.join('; ')
        return { status, tools }
      } catch (e) {
        return { status: { name, available: false, reason: reasonOf(e, cfg), tools: [], ms: Date.now() - start }, tools: [] }
      }
    })
  )
  return { servers: results.map((r) => r.status), tools: results.flatMap((r) => r.tools) }
}

/** Pure: tool schemas (OpenAI/Ollama function shape) for the discovered tools. */
export function mcpToolSchemas(tools) {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.qualified, description: `[MCP server "${t.server}"] ${t.description || t.name}`, parameters: t.inputSchema },
  }))
}

/** Pure: an MCP tools/call result as a tool result: text parts joined, other parts named, cut to 6,000 characters. */
export function formatMcpResult(server, tool, result) {
  const parts = []
  for (const c of Array.isArray(result?.content) ? result.content : []) {
    if (c?.type === 'text') parts.push(String(c.text ?? ''))
    else if (c?.type) parts.push(`[${c.type} content not shown]`)
  }
  if (result?.structuredContent && parts.length === 0) parts.push(JSON.stringify(result.structuredContent))
  const joined = parts.join('\n')
  const text = truncate(joined, MAX_RESULT_CHARS)
  const ok = result?.isError !== true
  return { ok, status: ok ? 'ok' : 'error', server, tool, result: text, truncated: joined.length > MAX_RESULT_CHARS }
}

/**
 * Call one allowed tool. Each call opens a fresh session (servers are few and calls rare). Never throws.
 * @returns {Promise<{ok: boolean, status: 'ok'|'error'|'unavailable'|'refused', server: string, tool: string,
 *   result?: string, truncated?: boolean, message?: string}>}
 */
export async function callMcpTool(config, server, tool, args = {}, { fetchImpl, signal } = {}) {
  const cfg = config.servers[server]
  if (!cfg) return { ok: false, status: 'refused', server, tool, message: `no MCP server "${server}" is configured` }
  if (!cfg.allow.includes(tool)) return { ok: false, status: 'refused', server, tool, message: 'that tool is not allowed' }
  if (args === null || typeof args !== 'object' || Array.isArray(args))
    return { ok: false, status: 'refused', server, tool, message: 'arguments must be an object' }
  try {
    const s = new McpHttpSession(cfg, fetchImpl)
    await s.initialize(signal)
    const result = await s.request('tools/call', { name: tool, arguments: args }, signal)
    return formatMcpResult(server, tool, result)
  } catch (e) {
    return {
      ok: false,
      status: 'unavailable',
      server,
      tool,
      message: `The MCP server "${server}" did not answer (${reasonOf(e, cfg)}). Tell the user; do not guess the result.`,
    }
  }
}

/**
 * A client over one config with cached discovery.
 * @param {object} config parsed by parseMcpConfig
 * @param {{fetchImpl?: typeof fetch, ttlMs?: number, failTtlMs?: number, now?: () => number}} [opts]
 */
export function createMcpClient(config, opts = {}) {
  const ttl = opts.ttlMs ?? DISCOVERY_TTL_MS
  const failTtl = opts.failTtlMs ?? DISCOVERY_FAIL_TTL_MS
  const now = opts.now ?? Date.now
  let cache = null
  const byQualified = () => cache?.value.then((d) => new Map(d.tools.map((t) => [t.qualified, t])))
  return {
    /** Discovery, cached for 60 s (15 s if a server was down). */
    discover({ force = false, signal } = {}) {
      if (!force && cache && now() - cache.at < cache.ttl) return cache.value
      const value = discoverMcp(config, { fetchImpl: opts.fetchImpl, signal })
      const entry = { at: now(), ttl, value }
      cache = entry
      value.then(
        (d) => {
          if (cache === entry && d.servers.some((x) => !x.available)) entry.ttl = failTtl
        },
        () => {
          if (cache === entry) cache = null
        }
      )
      return value
    },
    /** Call a discovered tool by its qualified name (mcp__server__tool). Refused if it was not discovered. */
    async call(qualified, args, { signal } = {}) {
      await this.discover({ signal })
      const t = (await byQualified()).get(qualified)
      if (!t) return { ok: false, status: 'refused', server: '', tool: qualified, message: `no discovered MCP tool "${qualified}"` }
      return callMcpTool(config, t.server, t.name, args, { fetchImpl: opts.fetchImpl, signal })
    },
    /** The effect class for the gate: "read" when the owner declared the tool read-only, else "external". */
    toolEffect(server, tool) {
      return (config.servers[server]?.readOnly ?? []).includes(tool) ? 'read' : 'external'
    },
  }
}
