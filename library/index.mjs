// The library module of Omni Fraymus OS: Kiwix client, place answers from offline maps, grounded quotes.
// Each file names what it was adapted from; see README.md.

export { createKiwixClient, KiwixError, htmlResults } from './kiwix.mjs'
export {
  decodeEntities,
  openingText,
  pageText,
  contentWords,
  wantsLibraryLookup,
  stem,
  titleOverlap,
  pickBest,
} from './text.mjs'
export {
  parsePlaceQuestion,
  normName,
  matchName,
  haversineKm,
  bearingDegrees,
  bearing,
  describePlace,
  LANDMARK_KINDS,
  NEARBY_KM,
  createPlaceLookup,
} from './places.mjs'
export {
  parseHeader,
  decompress,
  parseDirectory,
  zxyToTileId,
  findEntry,
  openArchive,
  decodePoints,
  lonLatToTile,
  tileToLonLat,
  MAX_READ_BYTES,
} from './pmtiles.mjs'
export {
  words,
  specificNumbers,
  sentences,
  longestSharedRun,
  matchSentence,
  quoteSpan,
  namesSomethingElse,
  groundSources,
  MIN_RUN_WORDS,
  MIN_RUN_CONTENT,
} from './grounded_quotes.mjs'
export { parseXml, decodeXml } from './xml.mjs'
