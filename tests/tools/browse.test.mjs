// Adapted from Fraymus Ultimate install/browse/tests/test_app.py (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  browseUrl,
  checkUrl,
  isPublicAddress,
  parseIPv6,
  parseCidr,
  htmlToText,
  resolveChecked,
  MAX_BYTES,
} from '../../tools/browse.mjs'

/** A resolver that answers from a table and fails like DNS for anything else. */
const resolverFor = (table) => async (host) => {
  if (!Object.hasOwn(table, host)) {
    const e = new Error(`getaddrinfo ENOTFOUND ${host}`)
    e.code = 'ENOTFOUND'
    throw e
  }
  return table[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
}
const up = async () => true
/** Test-only policy: the loopback server is allowed, everything else must be public. */
const loopbackToo = (ip) => ip === '127.0.0.1' || isPublicAddress(ip)

async function server(handler) {
  const hits = []
  const srv = http.createServer((req, res) => {
    hits.push({ url: req.url, host: req.headers.host, remote: req.socket.remoteAddress })
    handler(req, res)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  return {
    port,
    hits,
    close: () =>
      new Promise((r) => {
        srv.closeAllConnections()
        srv.close(() => r())
      }),
  }
}

const HTML =
  '<html><head><title>Hello Page</title><style>p{color:red}</style><script>var secret="x"</script></head><body>' +
  '<nav>Home | About | Login</nav><article><h1>Hello</h1>' +
  '<p>Real content sentence here. </p>'.repeat(40) +
  '<ul><li>first &amp; item</li><li>second</li></ul></article><footer>Copyright junk</footer></body></html>'

test('address policy: private, loopback, link-local, CGNAT, multicast, reserved and metadata ranges are refused', () => {
  for (const ip of [
    '127.0.0.1', '10.0.0.5', '172.31.250.13', '172.16.0.1', '192.168.250.10', '169.254.169.254', '100.100.100.100',
    '100.64.0.1', '0.0.0.0', '0.1.2.3', '192.0.0.8', '192.0.2.1', '198.51.100.7', '203.0.113.9', '198.18.0.1',
    '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', '::', '::1', 'fe80::1', 'fe80::1%eth0', 'fc00::1',
    'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:169.254.169.254', '64:ff9b::a00:1', 'ff02::1',
    '2001:db8::1', '2001::1', '2002:a00:1::1', '3fff::1', '100::1', '::1.2.3.4', 'fec0::1', 'not-an-ip', '', '1.2.3',
  ])
    assert.equal(isPublicAddress(ip), false, ip)
})

test('address policy: public IPv4, IPv6 and mapped public addresses pass; extra CIDRs are refused', () => {
  for (const ip of ['93.184.215.14', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '2a00:1450:4001:82a::200e', '::ffff:1.1.1.1'])
    assert.equal(isPublicAddress(ip), true, ip)
  assert.equal(isPublicAddress('8.8.8.8', ['8.8.0.0/16']), false)
  assert.equal(isPublicAddress('2606:4700::1', ['2606:4700::/32']), false)
})

test('IPv6 and CIDR parsing', () => {
  assert.equal(parseIPv6('::1'), 1n)
  assert.equal(parseIPv6('::ffff:1.2.3.4'), 0xffff01020304n)
  assert.equal(parseIPv6('1:2:3:4:5:6:7:8'), 0x00010002000300040005000600070008n)
  assert.equal(parseIPv6('1::'), 1n << 112n)
  assert.equal(parseIPv6('1:::2'), null)
  assert.equal(parseIPv6('12345::'), null)
  assert.deepEqual(parseCidr('10.0.0.0/8').prefix, 8)
  assert.throws(() => parseCidr('10.0.0.0/33'))
  assert.throws(() => parseCidr('nope/8'))
})

test('URL checks: schemes, credentials and malformed URLs', () => {
  for (const url of ['file:///etc/passwd', 'ftp://example.com/', 'gopher://x', 'javascript:alert(1)', 'http://user:pw@example.com/', 'http://example.com@127.0.0.1/', 'data:text/html,hi'])
    assert.throws(() => checkUrl(url), (e) => e.status === 'blocked', url)
  assert.deepEqual(checkUrl('https://example.com/a?b=1#frag'), { scheme: 'https', host: 'example.com', port: 443, path: '/a?b=1', href: 'https://example.com/a?b=1' })
  assert.equal(checkUrl('http://example.com:8080').port, 8080)
  assert.equal(checkUrl('http://[::1]:81/').host, '::1')
  assert.throws(() => checkUrl('x'.repeat(3000)), /too long/)
  assert.throws(() => checkUrl(''), /missing/)
})

test('a DNS answer with any private address is refused even if another record is public, and nothing is connected', async () => {
  let connected = false
  const r = await browseUrl('http://evil.test/', {
    resolver: resolverFor({ 'evil.test': ['93.184.215.14', '127.0.0.1'] }),
    networkUp: up,
    onConnect: () => (connected = true),
  })
  assert.equal(r.status, 'blocked')
  assert.equal(connected, false)
})

test('Docker service names, metadata, localhost and IP literals are refused', async () => {
  const resolver = resolverFor({ nomad_mysql: ['172.31.250.5'], 'metadata.google.internal': ['169.254.169.254'], localhost: ['127.0.0.1', '::1'] })
  for (const url of ['http://nomad_mysql:3306/', 'http://metadata.google.internal/computeMetadata/v1/', 'http://localhost:8080/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://0x7f.1/', 'http://[::ffff:7f00:1]/']) {
    const r = await browseUrl(url, { resolver, networkUp: up, onConnect: () => assert.fail('must not connect: ' + url) })
    assert.equal(r.status, 'blocked', url)
  }
})

test('pinning: the socket goes to the checked address, Host keeps the original name (loopback allowed only by a test override)', async () => {
  const s = await server((req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('pinned ok'))
  try {
    const resolver = resolverFor({ 'pinned.test': ['127.0.0.1'] })
    // default policy: refused, never connected
    const refused = await browseUrl(`http://pinned.test:${s.port}/p`, { resolver, networkUp: up })
    assert.equal(refused.status, 'blocked')
    assert.equal(s.hits.length, 0)
    // explicit test override: allowed, and the request carries the original host name
    const r = await browseUrl(`http://pinned.test:${s.port}/p?q=1`, { resolver, networkUp: up, allowAddress: loopbackToo })
    assert.equal(r.status, 'ok', r.message)
    assert.equal(r.text, 'pinned ok')
    assert.equal(r.address, '127.0.0.1')
    assert.equal(s.hits.length, 1)
    assert.equal(s.hits[0].host, `pinned.test:${s.port}`)
    assert.equal(s.hits[0].url, '/p?q=1')
  } finally {
    await s.close()
  }
})

test('pinning: the resolver is asked once per hop and its answer is what gets connected', async () => {
  const s = await server((req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('x'))
  try {
    let calls = 0
    // a rebinding resolver: first answer is the (allowed) loopback, any later answer would be private
    const resolver = async () => (calls++ === 0 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.9.9.9', family: 4 }])
    const r = await browseUrl(`http://rebind.test:${s.port}/`, { resolver, networkUp: up, allowAddress: loopbackToo })
    assert.equal(r.status, 'ok')
    assert.equal(calls, 1, 'no second lookup at connect time')
  } finally {
    await s.close()
  }
})

test('a redirect from a public-looking server to a private address is refused after the hop, never connected', async () => {
  const s = await server((req, res) => res.writeHead(302, { location: 'http://inside.test/admin' }).end())
  try {
    const seen = []
    const r = await browseUrl(`http://good.test:${s.port}/`, {
      resolver: resolverFor({ 'good.test': ['127.0.0.1'], 'inside.test': ['10.0.0.7'] }),
      networkUp: up,
      allowAddress: loopbackToo,
      onConnect: (c) => seen.push(c.host),
    })
    assert.equal(r.status, 'blocked')
    assert.deepEqual(seen, ['good.test'])
    assert.equal(s.hits.length, 1)
  } finally {
    await s.close()
  }
})

test('a redirect to a file: URL or to a loopback IP literal is refused', async () => {
  for (const location of ['file:///etc/passwd', 'http://127.0.0.2/', 'http://[::1]/x']) {
    const s = await server((req, res) => res.writeHead(301, { location }).end())
    try {
      const r = await browseUrl(`http://good.test:${s.port}/`, {
        resolver: resolverFor({ 'good.test': ['127.0.0.1'] }),
        networkUp: up,
        allowAddress: loopbackToo,
      })
      assert.equal(r.status, 'blocked', location)
    } finally {
      await s.close()
    }
  }
})

test('redirect loop is capped at 5 redirects', async () => {
  const s = await server((req, res) => res.writeHead(302, { location: '/' }).end())
  try {
    const r = await browseUrl(`http://loop.test:${s.port}/`, { resolver: resolverFor({ 'loop.test': ['127.0.0.1'] }), networkUp: up, allowAddress: loopbackToo })
    assert.equal(r.status, 'error')
    assert.match(r.message, /more than 5 redirects/)
    assert.equal(s.hits.length, 6)
  } finally {
    await s.close()
  }
})

test('follows a redirect, reports the final URL and title, extracts readable text', async () => {
  const s = await server((req, res) => {
    if (req.url === '/old') return res.writeHead(301, { location: '/new' }).end()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HTML)
  })
  try {
    const r = await browseUrl(`http://good.test:${s.port}/old`, { resolver: resolverFor({ 'good.test': ['127.0.0.1'] }), networkUp: up, allowAddress: loopbackToo })
    assert.equal(r.status, 'ok', r.message)
    assert.equal(r.finalUrl, `http://good.test:${s.port}/new`)
    assert.equal(r.title, 'Hello Page')
    assert.match(r.text, /^# Hello/)
    assert.match(r.text, /Real content sentence here\./)
    assert.match(r.text, /- first & item/)
    assert.doesNotMatch(r.text, /secret|color:red|Login|Copyright junk/)
    assert.equal(r.extractor, 'html-text')
  } finally {
    await s.close()
  }
})

test('byte cap: the body is cut at maxBytes and marked truncated; the default cap is 3 MB', async () => {
  const big = Buffer.alloc(MAX_BYTES + 500_000, 'x')
  const s = await server((req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(req.url === '/big' ? big : 'y'.repeat(5000)))
  try {
    const opts = { resolver: resolverFor({ 'good.test': ['127.0.0.1'] }), networkUp: up, allowAddress: loopbackToo }
    const r = await browseUrl(`http://good.test:${s.port}/`, { ...opts, maxBytes: 1000 })
    assert.equal(r.bytes, 1000)
    assert.equal(r.truncated, true)
    const d = await browseUrl(`http://good.test:${s.port}/big`, { ...opts, maxChars: 10 })
    assert.equal(d.bytes, MAX_BYTES)
    assert.equal(d.truncated, true)
    const exact = await browseUrl(`http://good.test:${s.port}/`, { ...opts, maxBytes: 5000 })
    assert.equal(exact.bytes, 5000)
    assert.equal(exact.truncated, false)
  } finally {
    await s.close()
  }
})

test('text cap: 12,000 characters by default, with a note', async () => {
  const s = await server((req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('y'.repeat(20_000)))
  try {
    const r = await browseUrl(`http://good.test:${s.port}/`, { resolver: resolverFor({ 'good.test': ['127.0.0.1'] }), networkUp: up, allowAddress: loopbackToo })
    assert.ok(r.text.startsWith('y'.repeat(12_000) + '\n\n...[truncated, 8000 more characters]'))
    assert.equal(r.truncated, true)
  } finally {
    await s.close()
  }
})

test('content types: JSON and plain text raw, PDF and images unsupported, charset honoured', async () => {
  const bodies = {
    '/json': ['application/json', Buffer.from('{"a":1}')],
    '/pdf': ['application/pdf', Buffer.from('%PDF-1.4')],
    '/pdf-sniff': ['', Buffer.from('%PDF-1.7 ...')],
    '/png': ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    '/latin1': ['text/plain; charset=iso-8859-1', Buffer.from([0x63, 0x61, 0x66, 0xe9])],
    '/meta': ['text/html', Buffer.concat([Buffer.from('<meta charset="windows-1252"><body><p>na'), Buffer.from([0xef]), Buffer.from('ve</p></body>')])],
  }
  const s = await server((req, res) => {
    const [ct, body] = bodies[req.url]
    res.writeHead(200, ct ? { 'content-type': ct } : {}).end(body)
  })
  try {
    const opts = { resolver: resolverFor({ 'good.test': ['127.0.0.1'] }), networkUp: up, allowAddress: loopbackToo }
    const get = (p) => browseUrl(`http://good.test:${s.port}${p}`, opts)
    const j = await get('/json')
    assert.equal(j.text, '{"a":1}')
    assert.equal(j.extractor, 'raw-json')
    for (const p of ['/pdf', '/pdf-sniff', '/png']) assert.equal((await get(p)).status, 'unsupported', p)
    assert.equal((await get('/latin1')).text, 'café')
    assert.equal((await get('/meta')).text, 'naïve')
  } finally {
    await s.close()
  }
})

test('timeout: a server that never answers is cut off', async () => {
  const s = await server(() => {})
  try {
    const t0 = Date.now()
    const r = await browseUrl(`http://slow.test:${s.port}/`, { resolver: resolverFor({ 'slow.test': ['127.0.0.1'] }), networkUp: up, allowAddress: loopbackToo, timeoutMs: 300 })
    assert.equal(r.status, 'error')
    assert.match(r.message, /timed out/)
    assert.ok(Date.now() - t0 < 5000)
  } finally {
    await s.close()
  }
})

test('offline: DNS failing everywhere is "offline"; an unknown host with the network up is an error', async () => {
  const off = await browseUrl('https://news.ycombinator.com/', { resolver: resolverFor({}), networkUp: async () => false })
  assert.equal(off.status, 'offline')
  const unknown = await browseUrl('https://no-such-host.invalid/', { resolver: resolverFor({}), networkUp: up })
  assert.equal(unknown.status, 'error')
  assert.match(unknown.message, /resolve/)
})

test('resolveChecked prefers IPv4 and connects to the IPv4 form of a mapped address', async () => {
  const a = await resolveChecked('dual.test', { resolver: resolverFor({ 'dual.test': ['2606:4700:4700::1111', '1.1.1.1'] }), networkUp: up })
  assert.deepEqual(a, { address: '1.1.1.1', family: 4 })
  const m = await resolveChecked('mapped.test', { resolver: resolverFor({ 'mapped.test': ['::ffff:1.1.1.1'] }), networkUp: up })
  assert.deepEqual(m, { address: '1.1.1.1', family: 4 })
})

test('htmlToText: falls back to the body when there is no article, drops header/nav/forms', () => {
  const t = htmlToText('<body><header>Site</header><form>Search</form><h2>Topic</h2><p>Body &#x2014; text&nbsp;here</p><table><tr><td>a</td><td>b</td></tr></table></body>')
  assert.match(t, /^## Topic/)
  assert.match(t, /Body — text here/)
  assert.doesNotMatch(t, /Site|Search/)
  assert.match(t, /a\s+b/)
})
