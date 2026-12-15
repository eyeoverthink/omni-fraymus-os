// The small XML reader behind the catalog and RSS search parsing (library/xml.mjs, new in Omni Fraymus OS).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseXml, decodeXml } from '../../library/index.mjs'
import { child, childText, childrenNamed, descendants } from '../../library/xml.mjs'

test('elements, attributes in either quote style, namespaces, CDATA, comments and entities', () => {
  const root = parseXml(`<?xml version="1.0"?>
<!-- top comment -->
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:o="urn:o">
  <title>A &amp; B &#233; &#x41; &unknown;</title>
  <o:totalResults>3</o:totalResults>
  <link href='/content/x' type="text/html" data-gt="a>b"/>
  <entry><title><![CDATA[<raw> & text]]></title></entry>
  <entry><title>Second</title><!-- <title>not a title</title> --></entry>
</feed>`)
  assert.equal(root.name, 'feed')
  assert.equal(childText(root, 'title'), 'A & B é A &unknown;')
  assert.equal(childText(root, 'totalResults'), '3', 'prefixes are stripped')
  const link = child(root, 'link')
  assert.deepEqual(link.attrs, { href: '/content/x', type: 'text/html', 'data-gt': 'a>b' })
  assert.deepEqual(childrenNamed(root, 'entry').map((e) => childText(e, 'title')), ['<raw> & text', 'Second'])
  assert.equal(descendants(root, 'title').length, 3)
  assert.equal(decodeXml('&lt;b&gt;'), '<b>')
})

test('no entity expansion from a DTD; unclosed and stray tags are tolerated', () => {
  const root = parseXml(`<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><r><a>&lol2;</a><b>open<c>x</r></b>`)
  assert.equal(root.name, 'r')
  assert.equal(childText(root, 'a'), '&lol2;', 'custom entities are left as written, never expanded')
  assert.equal(childText(child(root, 'b'), 'c'), 'x')
})

test('caps on size, depth and element count; no element at all is an error', () => {
  assert.throws(() => parseXml('<a>' + 'x'.repeat(100) + '</a>', { maxChars: 50 }), /over the 50 limit/)
  assert.throws(() => parseXml('<a>'.repeat(100)), /nested deeper than 64/)
  assert.throws(() => parseXml('<r>' + '<i/>'.repeat(20) + '</r>', { maxNodes: 10 }), /more than 10 elements/)
  assert.throws(() => parseXml('just text'), /no XML element/)
})
