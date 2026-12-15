// Adapted from Fraymus Ultimate admin/tests/unit/mcp_client.spec.ts (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  parseMcpConfig,
  parseRpcBody,
  parseSse,
  qualifiedName,
  discoverMcp,
  callMcpTool,
  createMcpClient,
  formatMcpResult,
  mcpToolSchemas,
  MCP_PROTOCOL_VERSION,
} from '../../tools/mcp_client.mjs'

/**
 * A fake Streamable-HTTP MCP server: status (read only), restart (never offered), echo, big; JSON or SSE replies.
 * SSE replies send a progress notification first and split the JSON over two data lines.
 */
async function fakeServer({ sse = false, extraTools = 0, failCall = false } = {}) {
  const calls = []
  const sessions = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const msg = JSON.parse(body)
      calls.push(msg.method)
      sessions.push(req.headers['mcp-session-id'] ?? null)
      assert.equal(req.headers['mcp-protocol-version'], MCP_PROTOCOL_VERSION)
      assert.match(req.headers.accept, /text\/event-stream/)
      if (msg.id === undefined) return res.writeHead(202).end()
      let result
      if (msg.method === 'initialize') result = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'fake' } }
      else if (msg.method === 'tools/list')
        result = {
          tools: [
            { name: 'status', description: 'Read-only status', inputSchema: { type: 'object', properties: {} } },
            { name: 'restart', description: 'Restarts things', inputSchema: { type: 'object', properties: {} } },
            { name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
            { name: 'big' },
            ...Array.from({ length: extraTools }, (_, i) => ({ name: `t${i}` })),
          ],
        }
      else if (msg.method === 'tools/call') {
        if (failCall) return res.writeHead(500).end('nope')
        const n = msg.params.name
        result =
          n === 'status'
            ? { content: [{ type: 'text', text: '{"healthy":true}' }] }
            : n === 'echo'
              ? { content: [{ type: 'text', text: String(msg.params.arguments.text) }, { type: 'image', data: 'xx' }] }
              : n === 'big'
                ? { content: [{ type: 'text', text: 'b'.repeat(10_000) }] }
                : { content: [{ type: 'text', text: 'boom' }], isError: true }
      } else return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } }))
      const reply = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }, null, 1)
      if (sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' })
        // the pretty-printed reply spans several data: lines, which SSE joins with "\n"
        const dataLines = reply.split('\n').map((l) => `data: ${l}`).join('\n')
        res.end(
          `: keep-alive\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n` +
            `event: message\n${dataLines}\n\n`
        )
      } else {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(reply)
      }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${srv.address().port}/mcp`,
    calls,
    sessions,
    close: () => new Promise((r) => (srv.closeAllConnections(), srv.close(() => r()))),
  }
}

test('config: allowlist required, "*" refused, readOnly must be a subset, stdio refused, bad names and URLs dropped', () => {
  const { config, problems } = parseMcpConfig({
    servers: {
      good: { url: 'http://127.0.0.1:1/mcp', allow: ['status', 'echo'], readOnly: ['status'], timeoutMs: 999999 },
      noallow: { url: 'http://127.0.0.1:1/mcp' },
      emptyallow: { url: 'http://127.0.0.1:1/mcp', allow: [] },
      star: { url: 'http://127.0.0.1:1/mcp', allow: ['*'] },
      starmixed: { url: 'http://127.0.0.1:1/mcp', allow: ['status', '*'] },
      rosuper: { url: 'http://127.0.0.1:1/mcp', allow: ['status'], readOnly: ['status', 'restart'] },
      stdio: { command: 'python', args: ['x.py'], allow: ['a'] },
      stdio2: { transport: 'stdio', url: 'http://x', allow: ['a'] },
      'bad name': { url: 'http://x', allow: ['a'] },
      ftp: { url: 'ftp://x', allow: ['a'] },
      creds: { url: 'http://u:p@x/mcp', allow: ['a'] },
      badhdr: { url: 'http://x', allow: ['a'], headers: { n: 1 } },
      off: { url: 'http://x', allow: ['a'], enabled: false },
    },
  })
  assert.deepEqual(Object.keys(config.servers), ['good'])
  assert.equal(config.servers.good.timeoutMs, 60_000)
  assert.deepEqual(config.servers.good.readOnly, ['status'])
  assert.equal(problems.length, 11)
  assert.ok(problems.some((p) => /stdio servers are not run/.test(p)))
  assert.ok(problems.some((p) => /starmixed: "allow" may not be "\*"/.test(p)))
  assert.ok(problems.some((p) => /rosuper: "readOnly" must be a subset of "allow" \(not allowed: restart\)/.test(p)))
  assert.equal(parseMcpConfig({}).problems.length, 1)
  assert.equal(parseMcpConfig(null).problems.length, 1)
})

test('discovery offers only allowlisted tools, namespaced by server, over JSON and SSE replies, keeping the session id', async () => {
  for (const sse of [false, true]) {
    const s = await fakeServer({ sse })
    try {
      const { config } = parseMcpConfig({ servers: { mender: { url: s.url, allow: ['status', 'echo', 'missing'], readOnly: ['status'] } } })
      const d = await discoverMcp(config)
      assert.equal(d.servers[0].available, true, d.servers[0].reason)
      assert.deepEqual(d.tools.map((t) => t.qualified), ['mcp__mender__status', 'mcp__mender__echo'])
      assert.deepEqual(d.tools.map((t) => t.readOnly), [true, false])
      assert.equal(d.servers[0].hidden, 2) // restart and big are not offered
      assert.match(d.servers[0].reason ?? '', /missing/)
      assert.equal(mcpToolSchemas(d.tools)[0].function.name, 'mcp__mender__status')
      assert.deepEqual(s.calls, ['initialize', 'notifications/initialized', 'tools/list'])
      assert.deepEqual(s.sessions, [null, 's1', 's1'], 'mcp-session-id sent after initialize')
      const r = await callMcpTool(config, 'mender', 'status', {})
      assert.equal(r.ok, true)
      assert.equal(r.result, '{"healthy":true}')
      const e = await callMcpTool(config, 'mender', 'echo', { text: 'hi' })
      assert.equal(e.result, 'hi\n[image content not shown]')
    } finally {
      await s.close()
    }
  }
})

test('calls: only allowed tools; an error result is reported as an error; results are cut to 6,000 characters', async () => {
  const s = await fakeServer()
  try {
    const { config } = parseMcpConfig({ servers: { m: { url: s.url, allow: ['status', 'big', 'restart'] } } })
    const refused = await callMcpTool(config, 'm', 'echo', {})
    assert.equal(refused.status, 'refused')
    assert.equal((await callMcpTool(config, 'nope', 'status', {})).status, 'refused')
    assert.equal((await callMcpTool(config, 'm', 'status', [1])).status, 'refused')
    assert.ok(!s.calls.includes('tools/call'), 'refusals never reach the server')
    const err = await callMcpTool(config, 'm', 'restart', {})
    assert.equal(err.ok, false)
    assert.equal(err.status, 'error')
    const big = await callMcpTool(config, 'm', 'big', {})
    assert.equal(big.truncated, true)
    assert.ok(big.result.startsWith('b'.repeat(6000) + '\n...[truncated 4000 characters]'))
  } finally {
    await s.close()
  }
})

test('at most 24 tools per server are offered', async () => {
  const s = await fakeServer({ extraTools: 30 })
  try {
    const allow = Array.from({ length: 30 }, (_, i) => `t${i}`)
    const { config } = parseMcpConfig({ servers: { many: { url: s.url, allow } } })
    const d = await discoverMcp(config)
    assert.equal(d.tools.length, 24)
    assert.match(d.servers[0].reason, /first 24/)
  } finally {
    await s.close()
  }
})

test('a server that is down is reported unavailable and offers no tools; a call to it fails honestly', async () => {
  const { config } = parseMcpConfig({ servers: { gone: { url: 'http://127.0.0.1:9/mcp', allow: ['status'], timeoutMs: 1000 } } })
  const d = await discoverMcp(config)
  assert.equal(d.servers[0].available, false)
  assert.ok(d.servers[0].reason)
  assert.equal(d.tools.length, 0)
  const s = await fakeServer({ failCall: true })
  try {
    const { config: c2 } = parseMcpConfig({ servers: { m: { url: s.url, allow: ['status'] } } })
    const r = await callMcpTool(c2, 'm', 'status', {})
    assert.equal(r.status, 'unavailable')
    assert.match(r.message, /HTTP 500/)
    assert.match(r.message, /do not guess/)
  } finally {
    await s.close()
  }
})

test('a server that never answers times out', async () => {
  const srv = http.createServer(() => {})
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const { config } = parseMcpConfig({ servers: { slow: { url: `http://127.0.0.1:${srv.address().port}/mcp`, allow: ['a'], timeoutMs: 500 } } })
    const d = await discoverMcp(config)
    assert.equal(d.servers[0].available, false)
    assert.match(d.servers[0].reason, /no answer within 500 ms/)
  } finally {
    srv.closeAllConnections()
    srv.close()
  }
})

test('discovery is cached for 60 s (15 s after a failure); calls go only to discovered tools; effect follows readOnly', async () => {
  const s = await fakeServer()
  try {
    const { config } = parseMcpConfig({
      servers: { m: { url: s.url, allow: ['status', 'echo'], readOnly: ['status'] }, gone: { url: 'http://127.0.0.1:9/mcp', allow: ['x'], timeoutMs: 500 } },
    })
    let t = 1_000_000
    const client = createMcpClient(config, { now: () => t })
    await client.discover()
    const lists = () => s.calls.filter((c) => c === 'tools/list').length
    assert.equal(lists(), 1)
    t += 14_000
    await client.discover()
    assert.equal(lists(), 1, 'cached')
    t += 2_000 // 16 s: a server was down, so the 15 s TTL applies
    await client.discover()
    assert.equal(lists(), 2)
    const ok = await client.call('mcp__m__status', {})
    assert.equal(ok.ok, true)
    assert.equal((await client.call('mcp__m__restart', {})).status, 'refused')
    assert.equal(client.toolEffect('m', 'status'), 'read')
    assert.equal(client.toolEffect('m', 'echo'), 'external')
    const healthy = createMcpClient(parseMcpConfig({ servers: { m: { url: s.url, allow: ['status'] } } }).config, { now: () => t })
    await healthy.discover()
    const before = lists()
    t += 59_000
    await healthy.discover()
    assert.equal(lists(), before, 'healthy discovery cached for 60 s')
    t += 2_000
    await healthy.discover()
    assert.equal(lists(), before + 1)
    await healthy.discover({ force: true })
    assert.equal(lists(), before + 2)
  } finally {
    await s.close()
  }
})

test('helpers: names, event-stream parsing, id matching, JSON-RPC errors', async () => {
  assert.equal(qualifiedName('my-srv', 'do.thing'), 'mcp__my-srv__do_thing')
  assert.equal(parseRpcBody('data: {"id":2,"result":1}\n\n', 'text/event-stream', 2).result, 1)
  assert.equal(parseRpcBody('data: {"id":1,"result":0}\n\ndata: {"id":2,\ndata: "result":7}\n\n', 'text/event-stream; charset=utf-8', 2).result, 7)
  assert.throws(() => parseRpcBody('data: {"id":1}\n', 'text/event-stream', 2), /no response/)
  assert.equal(parseRpcBody('[{"id":1,"result":"a"},{"id":2,"result":"b"}]', 'application/json', 2).result, 'b')
  assert.throws(() => parseRpcBody('{"id":9,"result":1}', 'application/json', 2), /does not match/)
  assert.deepEqual(parseSse(': c\nevent: x\ndata: a\ndata: b\n\ndata:c\n'), [{ event: 'x', data: 'a\nb' }, { event: 'message', data: 'c' }])
  assert.equal(formatMcpResult('s', 't', { isError: true, content: [{ type: 'text', text: 'bad' }] }).ok, false)
  assert.equal(formatMcpResult('s', 't', { structuredContent: { a: 1 } }).result, '{"a":1}')
  const s = await fakeServer()
  try {
    const { McpHttpSession } = await import('../../tools/mcp_client.mjs')
    const sess = new McpHttpSession({ url: s.url, timeoutMs: 2000 })
    await sess.initialize()
    await assert.rejects(sess.request('nope/method', {}), /no such method \(-32601\)/)
  } finally {
    await s.close()
  }
})
