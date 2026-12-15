import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import * as tools from '../../tools/index.mjs'

test('every tool has a contract: name, effect class, input schema, output description and run', () => {
  assert.deepEqual(Object.keys(tools.TOOLS).sort(), ['browse_url', 'render_video', 'run_python', 'run_shell', 'web_search'])
  for (const [name, t] of Object.entries(tools.TOOLS)) {
    assert.equal(t.name, name)
    assert.ok(['read', 'write', 'model', 'external'].includes(t.effect), name)
    assert.equal(typeof t.leavesMachine, 'boolean')
    assert.equal(t.inputSchema.type, 'object')
    assert.ok(Array.isArray(t.inputSchema.required) && t.inputSchema.required.length)
    assert.equal(t.inputSchema.additionalProperties, false)
    assert.equal(typeof t.output, 'string')
    assert.equal(typeof t.run, 'function')
  }
  assert.equal(tools.TOOLS.web_search.effect, 'read')
  assert.equal(tools.TOOLS.web_search.leavesMachine, true)
  assert.equal(tools.TOOLS.browse_url.leavesMachine, true)
  assert.equal(tools.TOOLS.run_shell.effect, 'write')
  assert.equal(tools.TOOLS.render_video.effect, 'write')
})

test('the module re-exports each implementation', () => {
  for (const name of ['browseUrl', 'isPublicAddress', 'webSearch', 'runSandbox', 'buildDockerArgs', 'renderVideo', 'storyboard', 'parseMcpConfig', 'createMcpClient'])
    assert.equal(typeof tools[name], 'function', name)
})

test('adapters pass host configuration from ctx, never from the arguments', async () => {
  const seen = []
  const srv = http.createServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [{ title: 'A', url: 'https://a.example/', content: 'x' }] }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const r = await tools.TOOLS.web_search.run({ query: 'q', category: 'news' }, { searxngUrl: `http://127.0.0.1:${srv.address().port}` })
    assert.equal(r.status, 'ok')
    assert.match(seen[0], /&categories=news$/)
  } finally {
    srv.closeAllConnections()
    srv.close()
  }
  const blocked = await tools.TOOLS.browse_url.run({ url: 'http://127.0.0.1/' })
  assert.equal(blocked.status, 'blocked')
  const noDir = await tools.TOOLS.render_video.run({ shots: [{ image: 'a.png', seconds: 1 }] }, {})
  assert.equal(noDir.status, 'invalid')
})

test('MCP contracts: read only when declared readOnly, otherwise external; no client means unavailable', async () => {
  const ro = tools.mcpToolContract({ server: 's', name: 'status', qualified: 'mcp__s__status', description: 'd', inputSchema: { type: 'object' }, readOnly: true })
  const rw = tools.mcpToolContract({ server: 's', name: 'restart', qualified: 'mcp__s__restart', description: '', inputSchema: { type: 'object' }, readOnly: false })
  assert.equal(ro.effect, 'read')
  assert.equal(rw.effect, 'external')
  assert.equal((await rw.run({}, {})).status, 'unavailable')
})
