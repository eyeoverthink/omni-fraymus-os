# library

The offline library of Omni Fraymus OS (DESIGN.md section 4.5): a client for kiwix-serve, place answers from offline
PMTiles maps and Wikipedia coordinates, and grounded quotes. Node 24+, ES modules, Node built-ins only.

```js
import { createKiwixClient, createPlaceLookup, groundSources } from './library/index.mjs'
```

Tests: `node --test tests/library/` (local fixture servers on 127.0.0.1 and fixture files written under
`tests/library/.tmp-*`, removed afterwards; no internet, no Docker).

## Files and where they come from

All ported code is from Fraymus Ultimate (Apache-2.0, Copyright 2026 Vaughn Scott; derived from Project NOMAD).

| File | Adapted from |
|---|---|
| `kiwix.mjs` | `admin/app/services/library_search_service.ts` |
| `text.mjs` | `admin/app/utils/library_text.ts` (`pageText` is new) |
| `places.mjs` | `admin/app/utils/places.ts` and `admin/app/services/place_lookup_service.ts` |
| `pmtiles.mjs` | `admin/app/utils/pmtiles.ts` |
| `grounded_quotes.mjs` | `admin/app/utils/grounded_quotes.ts` |
| `xml.mjs` | new (Fraymus read XML with regular expressions) |
| `index.mjs` | new: the public exports |

Tests ported: `admin/tests/unit/library_text.spec.ts`, `places.spec.ts` (question rules, names, distance, and the
PMTiles reader half), `grounded_quotes.spec.ts`. Fraymus has no separate PMTiles spec; its reader tests live in
`places.spec.ts` and are in `tests/library/pmtiles.test.mjs` here.

## kiwix.mjs

`createKiwixClient(baseUrl, { fetchImpl, timeoutMs = 10000, maxBytes = 8 MiB, catalogTtlMs = 10 min, log })`

`baseUrl` is the kiwix-serve address, e.g. `http://127.0.0.1:8080`; a root location such as `/kiwix` is kept.
Only GET requests, only to that server. Every request has `AbortSignal.timeout(timeoutMs)` covering the whole
request and body; bodies over `maxBytes` are refused (by `Content-Length` and while streaming). Redirects are followed
only within the same origin, at most 5. Failures throw `KiwixError` with `code`:

| code | meaning |
|---|---|
| `timeout` | no full answer within `timeoutMs` |
| `unreachable` | connection failed |
| `http` | non-2xx status (`status` is set) |
| `too_large` | body over `maxBytes` |
| `bad_response` | unreadable XML/JSON, or a redirect to another server |
| `bad_input` | a bad base URL, book name or article path (refused before any request) |

The client's methods:

- `listBooks({ fresh })` → `Book[]` from `/catalog/v2/entries?count=500` (OPDS Atom), cached for `catalogTtlMs`.
  `Book`: `{ name, path, pathPrefix, title, language, articleCount, fullText, updated, id }`. `path` is the book's
  content path segment (what the other methods take as `book`); `name` is the OPDS `<name>`; `fullText` is the
  `_ftindex:yes` tag. Entries whose content path is not one safe segment are dropped.
- `search(query, { books, limit = 5 })` → `SearchHit[]` `{ book, title, path, snippet }`. Calls
  `/search?books.name=…&pattern=…&pageLength=…&format=xml` and reads the RSS; on servers that answer with the HTML
  result page instead, reads that. Without `books`, searches every full-text-indexed book of the most common language
  (kiwix-serve refuses mixed languages). Hits from books not asked for are dropped. `limit` is 1 to 100. The query is
  sent as written.
- `suggest(query, book, { count = 10 })` → `{ title, path, kind }[]` from `/suggest`. `kind: 'path'` is an article;
  `kind: 'pattern'` is kiwix's "search for this" offer (`path` null).
- `fetchPage(book, path)` → `{ book, path, title, html, text, opening }`. `text` is the whole page's readable text
  (`pageText`), `opening` the paragraphs before the first `<h2>` (`openingText`). Paths with `.`, `..` or empty middle
  segments are refused.
- `coords(name)` → `{ title, lat, lon, book } | null`: the newest full-text-indexed book with "wikipedia" in its path,
  the suggestion whose title equals the name (after `normName`), and that page's `<span class="geo">lat; lon</span>`.
  Never throws; failures are passed to `log` and give null.
- `ground(question)` → cited chunk or null (never throws). Skips questions `wantsLibraryLookup` rejects; searches the
  question's content words (5 hits); takes the hit whose title shares the most content words by stem (at least one,
  ties keep kiwix's order); cites its opening, cut at a sentence end near 2500 characters, if at least 80 characters.

Cited chunk shape (both `ground`s):

```js
{ text, score,                 // library: min(0.9, 0.5 + 0.1 × shared title words); places: 0.9
  metadata: { article_title,   // the page or place name
              archive_title,   // library: "<page> — <book title>"; places: "<name> — offline map (Protomaps © OpenStreetMap contributors)"
              source,          // library: "/content/<book>/<path>"; places: "place:<normalised name>"
              origin } }       // 'library' | 'places'
```

`htmlResults(html)` (pure) reads kiwix's HTML search page into `{ title, link, snippet }[]`.

## text.mjs (pure)

- `decodeEntities(s)`: `&amp; &lt; &gt; &quot; &apos; &nbsp; &ndash; &mdash; &hellip; &minus;` and numeric references.
- `openingText(html)`: paragraphs (over 40 characters) before the first `<h2>`, skipping table, style, script, sup,
  figure and math content.
- `pageText(html)`: whole-page text; script, style, noscript, template, svg, math, head, sup, iframe and object
  dropped; one line per block element, no blank lines; table cells joined by ` | `.
- `contentWords(q)`: lower-case words without filler words and without numbers of 1 to 3 digits (years stay).
- `wantsLibraryLookup(q)`: false for requests to write or make something (poem, joke, story, …), for sums made only of
  numbers and maths words, and for questions with no content words.
- `stem(w)` drops one trailing `ies`, `es` or `s`. `titleOverlap(title, words)` counts shared stems.
  `pickBest(hits, words)` → `{ h, o } | null`.

## places.mjs

Pure rules:

- `parsePlaceQuestion(q)` → `{ kind: 'where' | 'distance' | 'around', name, near } | null`. Shapes: "where is X [in|near|by
  Y]", "how far is X from Y", "distance from|between X to|and Y", "directions to X from Y", "what's around|near X [near
  Y]". "Where is the nearest …" and similar searches give null. Questions under 6 or over 300 characters give null.
- `normName(s)`: lower case, accents and apostrophes removed, "the" removed, punctuation to spaces.
- `matchName(name, names)`: exact (normalised), or, for names of two words or more, a map name of two words or more
  that contains it as whole words.
- `haversineKm(a, b)`, `bearingDegrees(a, b)` (initial great-circle bearing), `bearing(a, b)` →
  `{ km (1 decimal), text: "7.7 km S" }` on a 16-point compass, or `{ km: 0, text: 'here' }` under 50 m.
- `describePlace(found, from, nearby)`: "X is a <kind> at latitude …, longitude … (<source>)." then "It is <d> km <dir>
  of <from> (straight-line distance; roads are longer)." then up to 8 landmarks (`LANDMARK_KINDS`) within
  `NEARBY_KM` (5 km), nearest first.

`createPlaceLookup({ mapsDir, library, log })` → `{ resolve, namesAround, ground, close }`:

- Reads every `*.pmtiles` file in `mapsDir` (unreadable ones are logged and skipped).
- `resolve(name, near?)`: (1) with `near`, the map's names within 15 km of it (layers `places` and `pois`, `name:en`
  before `name`); (2) the `locality` features of every map at zoom 8 (only for maps whose zoom-8 box is at most 400
  tiles), read once and kept; (3) `library.coords(name)`. Returns `{ name, kind, lat, lon, source } | null`.
- `namesAround({ lat, lon }, radiusKm)`: names in the most specific map holding the point, at the highest zoom from
  14 down to 7 whose box is at most 64 tiles.
- `ground(question)` → cited chunk (above) or null; never throws.
- `close()` closes the map files.

## pmtiles.mjs

`parseHeader`, `decompress` (none and gzip; output capped at 64 MiB), `parseDirectory`, `zxyToTileId` (Hilbert order),
`findEntry`, `openArchive(readRange)` → `{ header(), tile(z, x, y) }` (root plus up to three leaf levels, directory
cache, reads over 32 MiB refused, short reads are an error), `decodePoints(tile, layers)` → `{ [layer]: { extent,
points: [{ props, x, y }] } }` (point features only; string, float, double, int, uint, sint and bool values),
`lonLatToTile`, `tileToLonLat`.

## grounded_quotes.mjs (pure, no model call)

`groundSources(answer, question, docs, sources)` marks each source `quoted: true` with the page sentence as `quote`
(clipped to 280 characters) when some sentence of its docs either shares a run of at least 5 words, 3 of them content
words, with the answer, or holds a specific number (a decimal, 3+ digits, or a number with a measuring unit) that is
in the answer but not in the question, plus at least one shared content word. Otherwise `quoted: false`. Quoted
sources move first; nothing is removed. A sentence whose first code-style name (camelCase, snake_case, `name(`) is
not in the answer is skipped. The quote starts after page furniture (the last sentence end or number before the
shared run, at most 40 words back), and a chunk cut mid-word starts with "…". Helpers: `words`, `specificNumbers`,
`sentences`, `longestSharedRun`, `matchSentence`, `quoteSpan`, `namesSomethingElse`.

## xml.mjs

`parseXml(xml, { maxChars, maxDepth, maxNodes })` → `{ name, attrs, children, text }`. No DTD processing and no
entity expansion beyond the five XML entities and character references; size, depth (64) and element-count caps.

## Changed from Fraymus

- **Distance** is haversine and the direction is the initial great-circle bearing; Fraymus used a flat
  (equirectangular) approximation. The two are nearly the same for nearby places (both give "7.7 km S" for Bell Rock
  from Sedona); haversine is more accurate over long distances.
- **Catalog and search results** are read with a real (small, safe) XML parser instead of regular expressions, so
  attribute order and whitespace do not matter. Search falls back to the HTML result page; Fraymus only read RSS.
- **`search()` sends the query as written**; `ground()` reduces the question to content words first, which is what
  Fraymus' `search()` did internally. Hits carry `path` (Fraymus: `key`) and `snippet`.
- **Limits**: a size cap on every response, same-origin-only redirects, and `KiwixError` codes (Fraymus had a timeout
  only). The PMTiles reader refuses reads over 32 MiB and gzip output over 64 MiB, reports short reads and truncated
  tiles instead of decoding zeros, and does not keep a failed directory read cached.
- **Per-instance caches**: Fraymus kept the open maps and town lists in module globals and never closed the files;
  here each lookup owns them and `close()` releases them.
- **Tile boxes are clamped** to the world and to the map's minimum zoom.
