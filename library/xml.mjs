// New in Omni Fraymus OS (no Fraymus origin): a small, safe XML reader for kiwix-serve's OPDS (Atom) catalog and
// RSS search results. Fraymus read these with regular expressions; a tree is sturdier against attribute order,
// whitespace and namespaces.
//
// Safe by construction: no DTD processing, no external or custom entities (only the five XML ones and character
// references), and caps on input size, depth and node count, so a hostile or broken server cannot make it expand
// or recurse without bound.

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** Decode the five XML entities and numeric character references; anything else is left as written. */
export function decodeXml(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''
    }
    return XML_ENTITIES[e] ?? m
  })
}

/**
 * @typedef {{ name: string, attrs: Record<string, string>, children: XmlNode[], text: string }} XmlNode
 * `name` is the local name (namespace prefix removed, lower case kept as written). `text` is the node's own
 * character data (CDATA included), decoded and concatenated; children's text is not included.
 */

const ATTR = /([^\s=/>]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
const localName = (n) => {
  const i = n.indexOf(':')
  return i < 0 ? n : n.slice(i + 1)
}

/**
 * Parse an XML document into a tree. Tolerant of unclosed or stray end tags (they are closed or ignored), so a
 * slightly broken feed still reads; throws only when a cap is exceeded or there is no element at all.
 * @param {string} xml
 * @param {{ maxChars?: number, maxDepth?: number, maxNodes?: number }} [limits]
 * @returns {XmlNode} the root element
 */
export function parseXml(xml, { maxChars = 8_000_000, maxDepth = 64, maxNodes = 200_000 } = {}) {
  const src = String(xml)
  if (src.length > maxChars) throw new Error(`XML is ${src.length} characters, over the ${maxChars} limit`)
  const doc = { name: '#document', attrs: {}, children: [], text: '' }
  const stack = [doc]
  let nodes = 0
  let pos = 0
  while (pos < src.length) {
    const lt = src.indexOf('<', pos)
    const top = stack[stack.length - 1]
    if (lt < 0) {
      top.text += decodeXml(src.slice(pos))
      break
    }
    if (lt > pos) top.text += decodeXml(src.slice(pos, lt))
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      pos = end < 0 ? src.length : end + 3
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9)
      top.text += src.slice(lt + 9, end < 0 ? src.length : end)
      pos = end < 0 ? src.length : end + 3
    } else if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      // DOCTYPE and processing instructions are skipped, never interpreted (no DTD, no entity expansion).
      // An internal subset "[ ... ]" may contain ">" so skip past its closing "]>" when there is one.
      const bracket = src.indexOf('[', lt)
      const close = src.indexOf('>', lt)
      if (src.startsWith('<!DOCTYPE', lt) && bracket >= 0 && bracket < close) {
        const end = src.indexOf(']>', bracket)
        pos = end < 0 ? src.length : end + 2
      } else pos = close < 0 ? src.length : close + 1
    } else if (src[lt + 1] === '/') {
      const close = src.indexOf('>', lt)
      const name = localName(src.slice(lt + 2, close < 0 ? src.length : close).trim())
      // close the nearest open element of that name; a stray end tag is ignored
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === name) {
          stack.length = i
          break
        }
      }
      pos = close < 0 ? src.length : close + 1
    } else {
      // find the end of the tag, skipping ">" inside quoted attribute values
      let i = lt + 1
      let quote = ''
      for (; i < src.length; i++) {
        const c = src[i]
        if (quote) {
          if (c === quote) quote = ''
        } else if (c === '"' || c === "'") quote = c
        else if (c === '>') break
      }
      const inner = src.slice(lt + 1, i)
      pos = i + 1
      const selfClose = inner.endsWith('/')
      const body = selfClose ? inner.slice(0, -1) : inner
      const nameMatch = body.match(/^[^\s/>]+/)
      if (!nameMatch) {
        top.text += '<'
        pos = lt + 1
        continue
      }
      if (++nodes > maxNodes) throw new Error(`XML has more than ${maxNodes} elements`)
      const node = { name: localName(nameMatch[0]), attrs: {}, children: [], text: '' }
      ATTR.lastIndex = nameMatch[0].length
      let a
      while ((a = ATTR.exec(body))) {
        const key = a[1]
        node.attrs[key] = decodeXml(a[2] ?? a[3] ?? a[4] ?? '')
        const local = localName(key)
        if (local !== key && !(local in node.attrs)) node.attrs[local] = node.attrs[key]
      }
      top.children.push(node)
      if (!selfClose) {
        if (stack.length > maxDepth) throw new Error(`XML is nested deeper than ${maxDepth}`)
        stack.push(node)
      }
    }
  }
  const root = doc.children[0]
  if (!root) throw new Error('no XML element found')
  return root
}

/** Direct children named `name`. */
export const childrenNamed = (node, name) => (node?.children || []).filter((c) => c.name === name)
/** The first direct child named `name`, or null. */
export const child = (node, name) => (node?.children || []).find((c) => c.name === name) || null
/** The trimmed text of the first direct child named `name`, or ''. */
export const childText = (node, name) => (child(node, name)?.text || '').trim()

/** Every descendant named `name`, in document order. */
export function descendants(node, name, out = []) {
  for (const c of node?.children || []) {
    if (c.name === name) out.push(c)
    descendants(c, name, out)
  }
  return out
}
