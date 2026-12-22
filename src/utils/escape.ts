/**
 * HTML escaping utilities for XSS protection
 */

/**
 * HTML entities to escape
 */
const ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/**
 * Regex for matching characters that need escaping
 */
const ESCAPE_REGEX = /[&<>"']/g

/**
 * Escape HTML entities to prevent XSS
 *
 * @param html - HTML string to escape
 * @returns Escaped HTML string
 *
 * @example
 * escape('<script>alert("XSS")</script>')
 * // => '&lt;script&gt;alert(&quot;XSS&quot;)&lt;/script&gt;'
 */
export function escape(html: string): string {
  if (typeof html !== 'string') {
    return (html as string).replace(ESCAPE_REGEX, (char) => ESCAPE_MAP[char] || char)
  }
  const len = html.length
  let out = ''
  let last = 0
  for (let i = 0; i < len; i++) {
    const c = html.charCodeAt(i)
    if (c <= 62) {
      let replacement: string
      if (c === 38) replacement = '&amp;'
      else if (c === 60) replacement = '&lt;'
      else if (c === 62) replacement = '&gt;'
      else if (c === 34) replacement = '&quot;'
      else if (c === 39) replacement = '&#39;'
      else continue
      if (last < i) out += html.slice(last, i)
      out += replacement
      last = i + 1
    }
  }
  if (last === 0) return html
  return last < len ? out + html.slice(last) : out
}

/**
 * Unescape HTML entities
 *
 * @param html - HTML string to unescape
 * @returns Unescaped HTML string
 */
export function unescape(html: string): string {
  return html
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'ftp:', 'mailto:', 'tel:'])
const SCHEME_RE = /^([a-z][a-z\d+.-]*):/i

function decodeNumericEntity(match: string, code: string, radix: number): string {
  const codePoint = Number.parseInt(code, radix)
  if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return match
  }

  return String.fromCodePoint(codePoint)
}

function decodeProtocolEntities(value: string): string {
  return value
    .replace(/&#(\d+);?/g, (match, code: string) => decodeNumericEntity(match, code, 10))
    .replace(/&#x([\da-f]+);?/gi, (match, code: string) => decodeNumericEntity(match, code, 16))
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
}

function isSafeUrlSlow(url: string): boolean {
  const normalized = decodeProtocolEntities(url)
    .replace(/[\u0000-\u0020\u007F]/g, '')
    // CommonMark replaces NUL with U+FFFD before URL encoding.
    .replace(/\ufffd|%ef%bf%bd/gi, '')
  const scheme = SCHEME_RE.exec(normalized)
  return !scheme || SAFE_PROTOCOLS.has(`${scheme[1].toLowerCase()}:`)
}

/**
 * Check if a URL uses a dangerous protocol
 *
 * @param url - URL to check
 * @returns true if URL is safe
 */
export function isSafeUrl(url: string): boolean {
  if (typeof url !== 'string') return isSafeUrlSlow(url)
  const len = url.length
  let validScheme = true
  for (let i = 0; i < len; i++) {
    const c = url.charCodeAt(i)
    // Characters that require entity decoding or stripping before scheme inspection
    if (c <= 0x20 || c === 0x26 || c === 0x25 || c === 0x7f || c === 0xfffd) {
      return isSafeUrlSlow(url)
    }
    if (c === 0x3a) { // ':'
      if (i === 0 || !validScheme) return true
      if (i === 4) {
        const c0 = url.charCodeAt(0) | 32
        const c1 = url.charCodeAt(1) | 32
        const c2 = url.charCodeAt(2) | 32
        const c3 = url.charCodeAt(3) | 32
        return c0 === 104 && c1 === 116 && c2 === 116 && c3 === 112 // http
      }
      if (i === 5) {
        const c0 = url.charCodeAt(0) | 32
        const c1 = url.charCodeAt(1) | 32
        const c2 = url.charCodeAt(2) | 32
        const c3 = url.charCodeAt(3) | 32
        const c4 = url.charCodeAt(4) | 32
        return c0 === 104 && c1 === 116 && c2 === 116 && c3 === 112 && c4 === 115 // https
      }
      if (i === 3) {
        const c0 = url.charCodeAt(0) | 32
        const c1 = url.charCodeAt(1) | 32
        const c2 = url.charCodeAt(2) | 32
        return (c0 === 102 && c1 === 116 && c2 === 112) // ftp
          || (c0 === 116 && c1 === 101 && c2 === 108) // tel
      }
      if (i === 6) {
        return url.slice(0, 6).toLowerCase() === 'mailto'
      }
      return false
    }
    if (validScheme) {
      const lower = c | 32
      if (i === 0) {
        if (lower < 97 || lower > 122) validScheme = false
      } else if (
        (lower < 97 || lower > 122)
        && (c < 48 || c > 57)
        && c !== 43 && c !== 45 && c !== 46 // +, -, .
      ) {
        validScheme = false
      }
    }
  }
  return true
}

/**
 * Sanitize a URL by removing dangerous protocols and characters
 * Phase 5: Enhanced to handle null bytes and other attack vectors
 *
 * @param url - URL to sanitize
 * @returns Sanitized URL or empty string if dangerous
 */
export function sanitizeUrl(url: string): string {
  if (typeof url !== 'string') {
    const cleaned = (url as string).replace(/[\x00-\x1F\x7F]/g, '')
    return isSafeUrl(cleaned) ? cleaned : ''
  }
  let hasControl = false
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f) {
      hasControl = true
      break
    }
  }
  const cleaned = hasControl ? url.replace(/[\x00-\x1F\x7F]/g, '') : url

  // Check if the cleaned URL is safe
  return isSafeUrl(cleaned) ? cleaned : ''
}
