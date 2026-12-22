/** Optional GFM-only inline tokenization support. */

import type { InlineToken } from '../core/types.js'

function isAutolinkTrailingPunct(c: number): boolean {
  return c === 63 || c === 33 || c === 46 || c === 44 || c === 58 || c === 42 || c === 95 || c === 126
}

function isAutolinkWhitespace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11
    || (c >= 0xa0 && (c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff))
}

/**
 * An autolink without its trailing punctuation, scanned from the end: a
 * trailing-run pattern retried the run at every offset, which was quadratic
 * on a long run.
 */
export function trimAutolinkPunctuation(text: string): string {
  let end = text.length
  while (end > 0 && isAutolinkTrailingPunct(text.charCodeAt(end - 1))) end--
  return end === text.length ? text : text.slice(0, end)
}

type AutolinkResult = { token: InlineToken; raw: string }

export interface GfmInlineSupport {
  filterHtml(html: string): string
  /** Where each email autolink starts, and where it ends. */
  emailLinks(source: string): Map<number, number>
  /** The email autolink from `start` to `end`, built when it is used. */
  emailLink(source: string, start: number, end: number): AutolinkResult
  textPattern(extra: string, single: boolean): RegExp
  isAutolinkStart(char: number): boolean
  isTildeCloser(source: string, index: number): number
  tokenizeDelete(
    source: string,
    cursor: number,
    tildeClosers: number[][],
    tokenizeChildren: (text: string) => InlineToken[]
  ): { raw: string; token: InlineToken } | null
  tokenizeAutolink(source: string): { token: InlineToken; raw: string } | null
}

function findPosition(positions: number[], minimum: number): number {
  let low = 0
  let high = positions.length

  while (low < high) {
    const middle = low + Math.floor((high - low) / 2)
    if (positions[middle] < minimum) low = middle + 1
    else high = middle
  }

  return positions[low] ?? -1
}

export const gfmInlineSupport: GfmInlineSupport = {
  textPattern(extra, single) {
    return new RegExp(`^(?:(?!https?:\\/\\/|ftp:\\/\\/|www\\.)[^*_\`[<\\n\\\\!~${extra}])${single ? '' : '+'}`, 'i')
  },
  isAutolinkStart(char) {
    return char === 72 || char === 104 || char === 70 || char === 102 || char === 87 || char === 119
  },
  filterHtml(html) {
    return html.replace(/<(\/?)(title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)(?=[\t\n\f\r />])/gi, '&lt;$1$2')
  },
  emailLinks(source) {
    const links = new Map<number, number>()
    if (!source.includes('@')) return links
    // Scan each local-part run once. Retrying an email regex at every letter
    // would be quadratic on a long word without an @ character.
    const local = /(?:mailto:|xmpp:)?[a-z\d._+\-]+/gi
    const domain = /[a-z\d._-]+/iy
    const resource = /\/[a-z\d@.]+/iy
    let match: RegExpExecArray | null
    while ((match = local.exec(source))) {
      if (source[local.lastIndex] !== '@') continue
      domain.lastIndex = local.lastIndex + 1
      const host = domain.exec(source)
      if (!host) continue
      local.lastIndex = domain.lastIndex
      const name = host[0].replace(/\.+$/, '')
      if (!name.includes('.') || !/[a-z\d]$/i.test(name)) continue
      let end = host.index + name.length
      if (/^xmpp:/i.test(match[0])) {
        resource.lastIndex = end
        const suffix = resource.exec(source)
        if (suffix) end = resource.lastIndex
      }
      // Positions only: building every link's tokens here, before the
      // tokenizer counts them, would let a run of addresses build any number.
      links.set(match.index, end)
      local.lastIndex = end
    }
    return links
  },
  emailLink(source, start, end) {
    const raw = source.slice(start, end)
    const explicit = /^(?:mailto:|xmpp:)/i.test(raw)
    return {
      raw,
      token: { type: 'link', raw, href: explicit ? raw : `mailto:${raw}`, text: raw,
        tokens: [{ type: 'text', raw, text: raw }] },
    }
  },
  isTildeCloser(source, index) {
    if (source[index] !== '~' || source[index - 1] === '~') return 0
    const length = source[index + 1] === '~' ? 2 : 1
    if (source[index + length] === '~' || !index || /\s/.test(source[index - 1])) return 0
    return length
  },

  tokenizeDelete(source, cursor, tildeClosers, tokenizeChildren) {
    if (source[cursor - 1] === '~') return null
    const length = source[cursor + 1] === '~' ? 2 : 1
    if (source[cursor + length] === '~' || !source[cursor + length] || /\s/.test(source[cursor + length])) return null
    const closing = findPosition(tildeClosers[length], cursor + length + 1)
    if (closing === -1) return null

    const raw = source.slice(cursor, closing + length)
    const text = source.slice(cursor + length, closing)
    return { raw, token: { type: 'del', raw, text, tokens: tokenizeChildren(text) } }
  },

  tokenizeAutolink(source) {
    const len = source.length
    if (len < 5) return null
    const c0 = source.charCodeAt(0) | 32
    let prefixLen = 0
    let isWww = false
    if (c0 === 104) { // http:// or https://
      if (
        len < 8
        || (source.charCodeAt(1) | 32) !== 116
        || (source.charCodeAt(2) | 32) !== 116
        || (source.charCodeAt(3) | 32) !== 112
      ) {
        return null
      }
      const c4 = source.charCodeAt(4)
      if (c4 === 58 && source.charCodeAt(5) === 47 && source.charCodeAt(6) === 47) {
        prefixLen = 7
      } else if (
        len >= 9
        && (c4 | 32) === 115
        && source.charCodeAt(5) === 58
        && source.charCodeAt(6) === 47
        && source.charCodeAt(7) === 47
      ) {
        prefixLen = 8
      } else {
        return null
      }
    } else if (c0 === 119) { // www.
      if (
        (source.charCodeAt(1) | 32) !== 119
        || (source.charCodeAt(2) | 32) !== 119
        || source.charCodeAt(3) !== 46
      ) {
        return null
      }
      prefixLen = 4
      isWww = true
    } else if (c0 === 102) { // ftp://
      if (
        len < 7
        || (source.charCodeAt(1) | 32) !== 116
        || (source.charCodeAt(2) | 32) !== 112
        || source.charCodeAt(3) !== 58
        || source.charCodeAt(4) !== 47
        || source.charCodeAt(5) !== 47
      ) {
        return null
      }
      prefixLen = 6
    } else {
      return null
    }

    let end = prefixLen
    while (end < len) {
      const c = source.charCodeAt(end)
      if (c === 60 || isAutolinkWhitespace(c)) break
      end++
    }
    if (end === prefixLen) return null

    while (end > 0 && isAutolinkTrailingPunct(source.charCodeAt(end - 1))) end--

    if (end > 0 && source.charCodeAt(end - 1) === 41) { // ')'
      let open = 0
      let close = 0
      for (let i = 0; i < end; i++) {
        const c = source.charCodeAt(i)
        if (c === 40) open++
        else if (c === 41) close++
      }
      while (close > open && end > 0 && source.charCodeAt(end - 1) === 41) {
        end--
        close--
      }
    }

    let raw = end === len ? source : source.slice(0, end)
    if (raw.length > 0 && raw.charCodeAt(raw.length - 1) === 59) { // ';'
      const entitySuffix = /&[a-z\d]+;$/i.exec(raw)
      if (entitySuffix) raw = raw.slice(0, entitySuffix.index)
    }
    if (!raw) return null

    const href = isWww && raw.length >= 4 && raw.charCodeAt(3) === 46 ? `http://${raw}` : raw
    return {
      token: {
        type: 'link',
        raw,
        href,
        text: raw,
        tokens: [{ type: 'text', raw, text: raw }],
      },
      raw,
    }
  },
}
