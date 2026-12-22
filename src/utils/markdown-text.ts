import { namedEntity } from './entities-data.js'
import { isSafeUrl } from './escape.js'

const ENTITY_REGEX = /&(?:#([0-9]{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g
const MARKDOWN_DECODE_REGEX = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(?:#[0-9]{1,7}|#[xX][\da-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/g

// Characters left unchanged by encodeURI (excluding '%' so '%25' handling stays exact).
const ENCODE_URI_PASSTHROUGH = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128)
  for (let i = 33; i <= 126; i++) table[i] = 1
  table[34] = 0 // "
  table[37] = 0 // %
  table[60] = 0 // <
  table[62] = 0 // >
  table[91] = 0 // [
  table[92] = 0 // \
  table[93] = 0 // ]
  table[94] = 0 // ^
  table[96] = 0 // `
  table[123] = 0 // {
  table[124] = 0 // |
  table[125] = 0 // }
  return table
})()

/** Decode only complete references, after Markdown syntax has been recognized. */
export function decodeEntities(value: string): string {
  if (typeof value === 'string' && value.indexOf('&') === -1) return value
  return value.replace(ENTITY_REGEX,
    (raw, decimal: string, hex: string, name: string) => {
      if (name) return namedEntity(name + ';') ?? raw
      const point = parseInt(decimal || hex, decimal ? 10 : 16)
      return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)
        ? '\ufffd' : String.fromCodePoint(point)
    })
}

/** Escapes and entities are one pass: an escaped ampersand stays literal. */
export function decodeMarkdown(value: string): string {
  if (typeof value === 'string' && value.indexOf('\\') === -1 && value.indexOf('&') === -1) {
    return value
  }
  return value.replace(MARKDOWN_DECODE_REGEX,
    (raw, escaped: string) => escaped ?? decodeEntities(raw))
}

export function normalizeDestination(value: string): string {
  const decoded = decodeMarkdown(value)
  // Keep unsafe spellings available to the renderer's URL policy.
  if (!isSafeUrl(decoded)) return decoded
  if (typeof decoded === 'string') {
    let passthrough = true
    for (let i = 0; i < decoded.length; i++) {
      const c = decoded.charCodeAt(i)
      if (c >= 128 || ENCODE_URI_PASSTHROUGH[c] === 0) {
        passthrough = false
        break
      }
    }
    if (passthrough) return decoded
  }
  try {
    return encodeURI(decoded).replace(/%25([\da-f]{2})/gi, '%$1')
  } catch {
    return decoded
  }
}
