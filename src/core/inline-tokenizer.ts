/**
 * Inline tokenizer for parsing inline markdown elements
 */

import type { ImageToken, InlineRule, InlineToken, LinkReference } from './types.js'
import { consumeTokenBudget, releaseTokenBudget, type TokenBudget } from './token-budget.js'
import {
  chargeCustomToken, createInlineDocument, editableText, keepAltText, leafText, rendersChildren, SHARED_PIECE_LENGTH,
  type InlineDocument,
} from './custom-tokens.js'
import { delimiterFlags, resolveEmphasis, type EmphasisDelimiter } from './emphasis.js'
import { htmlTagEnd } from '../utils/html-syntax.js'
import { decodeEntities, decodeMarkdown, normalizeDestination } from '../utils/markdown-text.js'
import {
  gfmInlineSupport,
  type GfmInlineSupport,
} from '../inline/gfm-support.js'
import { registerInlineCustomFlag } from './builtin-rules.js'

/**
 * Inline regex patterns
 */
const PATTERNS = {
  // Escape (backslash)
  escape: /^\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/,

  // CommonMark angle autolinks: <scheme:destination> and <name@example.com>
  angleUri: /^<([A-Za-z][A-Za-z\d+.-]{1,31}:[^<>\x00-\x20]*)>/,
  angleEmail: /^<([A-Za-z\d.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z\d](?:[A-Za-z\d-]{0,61}[A-Za-z\d])?(?:\.[A-Za-z\d](?:[A-Za-z\d-]{0,61}[A-Za-z\d])?)*)>/,

  // Line break (two spaces + newline)
  br: /^ {2,}\n(?!\s*$)/,

  // Plain text (everything else)
  // Phase 6: Keep negative lookahead for autolinks (necessary for correct parsing)
  text: /^[^*_`[<\n\\!~]+/,
}

const INLINE_RULE_PRIORITIES: Readonly<Record<string, number>> = {
  escape: 1000,
  code: 900,
  strong: 800,
  em: 700,
  del: 650,
  link: 600,
  angleAutolink: 575,
  html: 550,
  br: 500,
  autolink: 400,
  text: 0,
}
const DEFAULT_CUSTOM_PRIORITY = 750
const HARD_MAX_INLINE_NESTING_DEPTH = 32
const MIN_INLINE_WORK_BUDGET = 10_000
type InlineResult = {
  token: InlineToken
  raw: string
  delimiter?: Omit<EmphasisDelimiter, 'index'>
  /** A custom rule's token, which may be shared, so it is never merged into. */
  custom?: boolean
}

interface ParsedLinkDestination {
  end: number
  href: string
  title?: string
}

interface DelimiterRun {
  start: number
  length: number
}

interface InlineWorkBudget {
  remaining: number
}

interface LinkScan {
  closingBrackets: number[]
  matchingBrackets: Map<number, number>
  openingAngles: number[]
  closingAngles: number[]
  whitespaces: number[]
  doubleQuotes: number[]
  singleQuotes: number[]
  matchingParentheses: Map<number, number>
  parenthesisBalance: Int32Array
  destinations: Map<number, ParsedLinkDestination | null>
  tildeClosers: number[][]
  emailLinks: Map<number, number>
  emailStarts: number[]
  backtickRuns: DelimiterRun[]
  backtickClosers: Map<number, DelimiterRun[]>
  htmlClosingAngles: number[]
  htmlComments: number[]
  htmlInstructions: number[]
  htmlCdata: number[]
  lineBreaks: number[]
  lastNonWhitespace: number
}

// Inputs without indexed syntax only read these empty indexes. No source text
// or returned tokens are retained here. Destination caching requires a matched
// bracket, which always selects a fresh scan instead. Its arrays are frozen so
// accidental array writes fail loudly in strict mode.
const FROZEN_EMPTY_NUMBERS = Object.freeze([]) as unknown as number[]
const EMPTY_LINK_SCAN: LinkScan = Object.freeze({
  closingBrackets: FROZEN_EMPTY_NUMBERS,
  matchingBrackets: new Map(),
  openingAngles: FROZEN_EMPTY_NUMBERS,
  closingAngles: FROZEN_EMPTY_NUMBERS,
  whitespaces: FROZEN_EMPTY_NUMBERS,
  doubleQuotes: FROZEN_EMPTY_NUMBERS,
  singleQuotes: FROZEN_EMPTY_NUMBERS,
  matchingParentheses: new Map(),
  parenthesisBalance: new Int32Array(0),
  destinations: new Map(),
  tildeClosers: Object.freeze([FROZEN_EMPTY_NUMBERS, FROZEN_EMPTY_NUMBERS, FROZEN_EMPTY_NUMBERS]) as unknown as number[][],
  emailLinks: new Map(),
  emailStarts: FROZEN_EMPTY_NUMBERS,
  backtickRuns: Object.freeze([]) as unknown as DelimiterRun[],
  backtickClosers: new Map(),
  htmlClosingAngles: FROZEN_EMPTY_NUMBERS,
  htmlComments: FROZEN_EMPTY_NUMBERS,
  htmlInstructions: FROZEN_EMPTY_NUMBERS,
  htmlCdata: FROZEN_EMPTY_NUMBERS,
  lineBreaks: FROZEN_EMPTY_NUMBERS,
  lastNonWhitespace: -1,
})

const EMPTY_REFERENCES: ReadonlyMap<string, LinkReference> = /* @__PURE__ */ new Map()

// Stop characters for plain text runs: \n ! * < [ \ _ ` ~
const PLAIN_TEXT_STOP = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128)
  table[10] = 1  // \n
  table[33] = 1  // !
  table[42] = 1  // *
  table[60] = 1  // <
  table[91] = 1  // [
  table[92] = 1  // \
  table[95] = 1  // _
  table[96] = 1  // `
  table[126] = 1 // ~
  return table
})()

// Same table plus `2` for GFM autolink start candidates (h/H, f/F, w/W)
const PLAIN_TEXT_STOP_GFM = /* @__PURE__ */ (() => {
  const table = PLAIN_TEXT_STOP.slice()
  table[70] = 2  // F
  table[72] = 2  // H
  table[87] = 2  // W
  table[102] = 2 // f
  table[104] = 2 // h
  table[119] = 2 // w
  return table
})()

function startsWithAutolinkPrefix(source: string, index: number, limit: number): boolean {
  const c0 = source.charCodeAt(index) | 32
  if (c0 === 104) { // h -> http:// or https://
    if (index + 7 > limit) return false
    if (
      (source.charCodeAt(index + 1) | 32) !== 116
      || (source.charCodeAt(index + 2) | 32) !== 116
      || (source.charCodeAt(index + 3) | 32) !== 112
    ) {
      return false
    }
    const c4 = source.charCodeAt(index + 4)
    if (c4 === 58) { // :
      return source.charCodeAt(index + 5) === 47 && source.charCodeAt(index + 6) === 47
    }
    return (c4 | 32) === 115
      && index + 8 <= limit
      && source.charCodeAt(index + 5) === 58
      && source.charCodeAt(index + 6) === 47
      && source.charCodeAt(index + 7) === 47
  }
  if (c0 === 119) { // w -> www.
    return index + 4 <= limit
      && (source.charCodeAt(index + 1) | 32) === 119
      && (source.charCodeAt(index + 2) | 32) === 119
      && source.charCodeAt(index + 3) === 46
  }
  if (c0 === 102) { // f -> ftp://
    return index + 6 <= limit
      && (source.charCodeAt(index + 1) | 32) === 116
      && (source.charCodeAt(index + 2) | 32) === 112
      && source.charCodeAt(index + 3) === 58
      && source.charCodeAt(index + 4) === 47
      && source.charCodeAt(index + 5) === 47
  }
  return false
}

function scanPlainTextEnd(
  source: string,
  start: number,
  limit: number,
  checkGfmAutolink: boolean
): number {
  let i = start
  if (!checkGfmAutolink) {
    while (i < limit) {
      const c = source.charCodeAt(i)
      if (c < 128 && PLAIN_TEXT_STOP[c] !== 0) break
      i++
    }
    return i
  }
  while (i < limit) {
    const c = source.charCodeAt(i)
    if (c < 128) {
      const kind = PLAIN_TEXT_STOP_GFM[c]
      if (kind !== 0) {
        if (kind === 1) break
        const nextLower = source.charCodeAt(i + 1) | 32
        if ((nextLower === 116 || nextLower === 119) && startsWithAutolinkPrefix(source, i, limit)) {
          break
        }
      }
    }
    i++
  }
  return i
}

// Bitflags for indexed syntax pre-scan
const HAS_BACKTICK = 1
const HAS_BRACKET = 2
const HAS_ANGLE = 4
const HAS_TILDE = 8
const HAS_NEWLINE = 16
const HAS_AT = 32

const INDEXED_SYNTAX_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128)
  table[96] = HAS_BACKTICK // `
  table[91] = HAS_BRACKET  // [
  table[93] = HAS_BRACKET  // ]
  table[60] = HAS_ANGLE    // <
  table[126] = HAS_TILDE   // ~
  table[10] = HAS_NEWLINE  // \n
  table[64] = HAS_AT       // @
  return table
})()

function scanIndexedSyntaxFlags(src: string): number {
  let flags = 0
  const len = src.length
  let i = 0
  const unrolled = len - 3
  while (i < unrolled) {
    const c0 = src.charCodeAt(i)
    const c1 = src.charCodeAt(i + 1)
    const c2 = src.charCodeAt(i + 2)
    const c3 = src.charCodeAt(i + 3)
    if (c0 < 128) flags |= INDEXED_SYNTAX_TABLE[c0]
    if (c1 < 128) flags |= INDEXED_SYNTAX_TABLE[c1]
    if (c2 < 128) flags |= INDEXED_SYNTAX_TABLE[c2]
    if (c3 < 128) flags |= INDEXED_SYNTAX_TABLE[c3]
    i += 4
  }
  while (i < len) {
    const c = src.charCodeAt(i)
    if (c < 128) flags |= INDEXED_SYNTAX_TABLE[c]
    i++
  }
  return flags
}

interface ResolvedInlineRule {
  rule: InlineRule
  priority: number
  order: number
}

/**
 * Options for inline tokenizer
 */
export interface InlineTokenizerOptions {
  /** When true, bare newlines produce <br> (GFM-style line breaks) */
  breaks?: boolean
  /** When false, skip strikethrough and autolink parsing */
  gfm?: boolean
  /** When true, preserve raw inline HTML tokens. */
  allowHtml?: boolean
  /**
   * The rendered HTML's limit, which bounds the text custom rules' tokens
   * give, and their descendants without a token budget. A parser sets the
   * allowances for all of a document's calls with `withDocument`.
   */
  maxOutputLength?: number
}

/**
 * Inline tokenizer class
 */
/** Internal tokenizer implementation with injectable optional syntax support. */
export class InlineTokenizerBase {
  /** Custom inline rules indexed by trigger char code */
  private customCharMap: Map<number, ResolvedInlineRule[]>
  /** Custom inline rules without trigger chars (checked as fallback) */
  private customGeneralRules: ResolvedInlineRule[]
  /** Whether any custom inline rules are registered */
  private readonly hasCustomRules: boolean
  /** Text pattern adapted for custom rule trigger chars */
  private textPattern: RegExp
  /** Inline tokenizer options */
  private inlineOptions: InlineTokenizerOptions
  private document: InlineDocument | undefined
  /** Optional GFM-only tokenizer implementation. */
  private gfmSupport?: GfmInlineSupport

  constructor(
    customRules: InlineRule[] = [],
    options: InlineTokenizerOptions = {},
    gfmSupport?: GfmInlineSupport
  ) {
    this.inlineOptions = options
    this.gfmSupport = options.gfm === true ? gfmSupport : undefined
    this.customCharMap = new Map()
    this.customGeneralRules = []

    const triggerCharSet = new Set<number>()
    let hasGeneralRules = false

    for (const [order, rule] of customRules.entries()) {
      const resolved = {
        rule,
        priority: this.resolveRulePriority(rule),
        order,
      }
      if (rule.triggerChars && rule.triggerChars.length > 0) {
        for (const charCode of rule.triggerChars) {
          triggerCharSet.add(charCode)
          const existing = this.customCharMap.get(charCode)
          if (existing) {
            existing.push(resolved)
          } else {
            this.customCharMap.set(charCode, [resolved])
          }
        }
      } else {
        hasGeneralRules = true
        this.customGeneralRules.push(resolved)
      }
    }

    const byPriority = (left: ResolvedInlineRule, right: ResolvedInlineRule): number => (
      right.priority - left.priority || left.order - right.order
    )
    this.customGeneralRules.sort(byPriority)
    for (const [charCode, rules] of this.customCharMap) {
      rules.sort(byPriority)
      if (this.customGeneralRules.length > 0) {
        this.customCharMap.set(
          charCode,
          [...rules, ...this.customGeneralRules].sort(byPriority)
        )
      }
    }

    this.hasCustomRules = this.customCharMap.size > 0 || this.customGeneralRules.length > 0
    registerInlineCustomFlag(this, this.hasCustomRules)

    const extra = [...triggerCharSet].map(code => `\\u${code.toString(16).padStart(4, '0')}`).join('')
    this.textPattern = this.gfmSupport
      ? this.gfmSupport.textPattern(extra, hasGeneralRules)
      : extra || hasGeneralRules
        ? new RegExp(`^[^*_\`[<\\n\\\\!~${extra}]${hasGeneralRules ? '' : '+'}`)
        : PATTERNS.text
  }

  /**
   * Tokenize inline markdown string
   * Phase 6: Optimized with fast-path checks to avoid unnecessary regex execution
   *
   * @param src - Inline markdown source
   * @returns Array of inline tokens
   */
  tokenize(
    src: string,
    references: ReadonlyMap<string, LinkReference> = EMPTY_REFERENCES,
    tokenBudget?: TokenBudget
  ): InlineToken[] {
    if (!this.hasCustomRules && !this.document) {
      return this.tokenizeInternal(src, references, 0, {
        remaining: Math.max(MIN_INLINE_WORK_BUDGET, src.length * 2),
      }, tokenBudget)
    }
    const outer = this.document
    this.document = outer ?? createInlineDocument(tokenBudget, this.inlineOptions.maxOutputLength)
    try {
      return this.tokenizeInternal(src, references, 0, {
        remaining: Math.max(MIN_INLINE_WORK_BUDGET, src.length * 2),
      }, tokenBudget)
    } finally {
      this.document = outer
    }
  }

  /**
   * Runs the `tokenize` calls for one document against one set of
   * allowances for custom rules' tokens. A call outside this has its own.
   */
  withDocument<T>(document: InlineDocument, tokenize: () => T): T {
    const outer = this.document
    this.document = document
    try {
      return tokenize()
    } finally {
      this.document = outer
    }
  }

  private tokenizeInternal(
    src: string,
    references: ReadonlyMap<string, LinkReference>,
    depth: number,
    workBudget: InlineWorkBudget,
    tokenBudget?: TokenBudget,
    allowExtendedAutolinks = true
  ): InlineToken[] {
    if (depth >= HARD_MAX_INLINE_NESTING_DEPTH || workBudget.remaining < src.length) {
      if (src) consumeTokenBudget(tokenBudget)
      return src ? [{ type: 'text', raw: src, text: src }] : []
    }
    workBudget.remaining -= src.length

    // A complete plain-text match needs no delimiter or link indexes. Custom
    // rules still run through normal priority dispatch, even without triggers.
    const noCustom = !this.hasCustomRules
    const hasGfm = this.gfmSupport !== undefined
    const checkGfmAutolinks = allowExtendedAutolinks && hasGfm
    let initialPlainEnd = 0
    if (src && noCustom) {
      initialPlainEnd = scanPlainTextEnd(src, 0, src.length, checkGfmAutolinks)
      if (initialPlainEnd === src.length && !(checkGfmAutolinks && src.includes('@'))) {
        consumeTokenBudget(tokenBudget)
        return [{ type: 'text', raw: src, text: decodeEntities(src) }]
      }
    }

    const tokens: InlineToken[] = []
    const delimiters: EmphasisDelimiter[] = []
    const linkScan = this.createLinkScan(src, allowExtendedAutolinks)
    const srcLen = src.length
    let cursor = 0
    let fallbackTextIndex = -1

    if (noCustom) {
      const gfm = this.gfmSupport
      const hasEmailLinks = allowExtendedAutolinks && linkScan.emailLinks.size > 0
      const hasEmailStarts = linkScan.emailStarts.length > 0
      while (cursor < srcLen) {
        const char = src.charCodeAt(cursor)

        // Fast inline plain text run without allocating a wrapper result object
        if (
          (char >= 128 || PLAIN_TEXT_STOP[char] === 0)
          && !(hasEmailLinks && linkScan.emailLinks.has(cursor))
          && !(char === 32 && src.charCodeAt(cursor + 1) === 32)
          && !(
            allowExtendedAutolinks
            && gfm
            && (char === 104 || char === 119 || char === 102 || char === 72 || char === 87 || char === 70)
            && startsWithAutolinkPrefix(src, cursor, srcLen)
          )
        ) {
          let limit = srcLen
          if (hasEmailStarts) {
            const nextEmail = this.findPosition(linkScan.emailStarts, cursor + 1)
            if (nextEmail >= 0) limit = nextEmail
          }
          const end = cursor === 0 && initialPlainEnd > 0
            ? (initialPlainEnd < limit ? initialPlainEnd : limit)
            : scanPlainTextEnd(src, cursor, limit, checkGfmAutolinks)
          if (end > cursor) {
            const raw = cursor === 0 && end === srcLen ? src : src.slice(cursor, end)
            const text = decodeEntities(raw)
            const previous = fallbackTextIndex >= 0 ? tokens[fallbackTextIndex] : undefined
            if (fallbackTextIndex === tokens.length - 1 && previous?.type === 'text') {
              previous.raw += raw
              previous.text += text
            } else {
              consumeTokenBudget(tokenBudget)
              tokens.push({ type: 'text', raw, text })
            }
            fallbackTextIndex = tokens.length - 1
            cursor = end
            continue
          }
        }

        // Fast inline emphasis delimiter run without wrapper object
        if ((char === 42 || char === 95) && !(hasEmailLinks && linkScan.emailLinks.has(cursor))) {
          let end = cursor + 1
          while (src.charCodeAt(end) === char) end++
          const raw = src.slice(cursor, end)
          const flags = delimiterFlags(src, cursor, raw.length)
          consumeTokenBudget(tokenBudget)
          delimiters.push({
            index: tokens.length,
            start: cursor,
            length: raw.length,
            char: char === 42 ? '*' : '_',
            open: flags.open,
            close: flags.close,
          })
          tokens.push({ type: 'text', raw, text: raw })
          fallbackTextIndex = -1
          cursor = end
          continue
        }

        // Before tokenizing at a line break, which a hard break would discard
        // without returning what the token was charged.
        if (char === 10) {
          const previous = tokens.length > 0 ? tokens[tokens.length - 1] : undefined
          if (previous?.type === 'text') {
            let start = previous.raw.length
            while (start > 0 && (previous.raw.charCodeAt(start - 1) === 32 || previous.raw.charCodeAt(start - 1) === 9)) start--
            if (start < previous.raw.length) {
              const spaceLen = previous.raw.length - start
              let allSpaces = spaceLen >= 2
              if (allSpaces) {
                for (let s = start; s < previous.raw.length; s++) {
                  if (previous.raw.charCodeAt(s) !== 32) { allSpaces = false; break }
                }
              }
              const spaces = previous.raw.slice(start)
              previous.raw = previous.raw.slice(0, start)
              previous.text = previous.text.slice(0, previous.text.length - spaceLen)
              if (allSpaces) {
                consumeTokenBudget(tokenBudget)
                tokens.push({ type: 'br', raw: spaces + '\n' })
                cursor++; fallbackTextIndex = -1; continue
              }
            }
          }
        }

        const token = this.tokenizeAtFast(
          src,
          cursor,
          char,
          references,
          linkScan,
          depth,
          workBudget,
          tokenBudget,
          allowExtendedAutolinks
        )
        if (token) {
          const plain = token.token.type === 'text' && !token.delimiter && token.raw.indexOf('\n') === -1
          const previous = fallbackTextIndex >= 0 ? tokens[fallbackTextIndex] : undefined
          if (
            plain && token.token.type === 'text'
            && fallbackTextIndex === tokens.length - 1 && previous?.type === 'text'
          ) {
            previous.raw += token.token.raw
            previous.text += token.token.text
          } else {
            consumeTokenBudget(tokenBudget)
            if (token.delimiter) delimiters.push({ ...token.delimiter, index: tokens.length })
            tokens.push(token.token)
          }
          fallbackTextIndex = plain ? tokens.length - 1 : -1
          cursor += token.raw.length
        } else {
          if (
            char === 91
            && this.findPosition(linkScan.closingBrackets, cursor + 1) === -1
          ) {
            let end = cursor + 1
            while (src.charCodeAt(end) === 91) end++
            const raw = src.slice(cursor, end)
            consumeTokenBudget(tokenBudget)
            tokens.push({ type: 'text', raw, text: raw })
            fallbackTextIndex = tokens.length - 1
            cursor = end
            continue
          }

          if (char === 33 || char === 60) {
            let end = cursor + 1
            while (src.charCodeAt(end) === char) end++
            const preserveLast = (
              (char === 33 && src.charCodeAt(end) === 91)
              || (char === 60 && end < srcLen)
            )
            if (preserveLast) end--
            if (end > cursor) {
              const raw = src.slice(cursor, end)
              fallbackTextIndex = this.appendFallbackText(tokens, fallbackTextIndex, raw, tokenBudget)
              cursor = end
              continue
            }
          }

          fallbackTextIndex = this.appendFallbackText(tokens, fallbackTextIndex, src[cursor], tokenBudget)
          if (char === 10) fallbackTextIndex = -1
          cursor++
        }
      }

      return resolveEmphasis(tokens, delimiters, src, tokenBudget, HARD_MAX_INLINE_NESTING_DEPTH - depth, undefined)
    }

    while (cursor < srcLen) {
      const char = src.charCodeAt(cursor)

      // Before tokenizing at a line break, which a hard break would discard
      // without returning what the token was charged.
      if (char === 10) {
        const previous = tokens.length > 0 ? tokens[tokens.length - 1] : undefined
        if (previous?.type === 'text') {
          // Scanned from the end, so a long piece of text costs only its
          // trailing spaces.
          let start = previous.raw.length
          while (start > 0 && (previous.raw.charCodeAt(start - 1) === 32 || previous.raw.charCodeAt(start - 1) === 9)) start--
          const spaces = previous.raw.slice(start)
          if (spaces) {
            // A copy: the token may be one a custom rule returns every time.
            const trimmed = editableText(previous)
            trimmed.raw = previous.raw.slice(0, -spaces.length)
            trimmed.text = previous.text.slice(0, -spaces.length)
            // A rule's token with children is released by its measure.
            if ('tokens' in previous) {
              const measure = this.document!.measures.get(previous)
              if (measure) this.document!.measures.set(trimmed, measure)
            }
            tokens[tokens.length - 1] = trimmed
            if (spaces.length >= 2 && /^ {2,}$/.test(spaces)) {
              consumeTokenBudget(tokenBudget)
              tokens.push({ type: 'br', raw: spaces + '\n' })
              cursor++; fallbackTextIndex = -1; continue
            }
          }
        }
      }
      const token = this.tokenizeAt(
        src,
        cursor,
        char,
        references,
        linkScan,
        depth,
        workBudget,
        tokenBudget,
        allowExtendedAutolinks
      )
      if (token) {
        this.assertProgress('inline tokenizer', src, cursor, token.raw)
        // Plain text, such as an escape, joins the text before it now rather
        // than when the paragraph ends, so a run of escapes holds one piece.
        // Text holding a line break stays apart, for the same reason as the
        // line break below.
        const plain = token.token.type === 'text' && !token.delimiter && !token.custom
          && token.raw.indexOf('\n') === -1
        const previous = fallbackTextIndex >= 0 ? tokens[fallbackTextIndex] : undefined
        if (
          plain && token.token.type === 'text'
          && fallbackTextIndex === tokens.length - 1 && previous?.type === 'text'
        ) {
          previous.raw += token.token.raw
          previous.text += token.token.text
        } else {
          consumeTokenBudget(tokenBudget)
          if (token.delimiter) delimiters.push({ ...token.delimiter, index: tokens.length })
          tokens.push(token.token)
        }
        fallbackTextIndex = plain ? tokens.length - 1 : -1
        cursor += token.raw.length
      } else {
        fallbackTextIndex = this.appendFallbackText(
          tokens,
          fallbackTextIndex,
          src[cursor],
          tokenBudget
        )
        // Each line's text starts a piece: its trailing spaces are trimmed
        // at the next break, and trimming a piece that grew across lines
        // would copy it at every line.
        if (char === 10) fallbackTextIndex = -1
        cursor++
      }
    }

    return resolveEmphasis(tokens, delimiters, src, tokenBudget, HARD_MAX_INLINE_NESTING_DEPTH - depth, this.document?.custom ? this.document.measures : undefined)
  }

  private appendFallbackText(
    tokens: InlineToken[],
    fallbackTextIndex: number,
    raw: string,
    tokenBudget?: TokenBudget
  ): number {
    const previous = tokens[fallbackTextIndex]
    if (fallbackTextIndex === tokens.length - 1 && previous?.type === 'text') {
      previous.raw += raw
      previous.text += raw
      return fallbackTextIndex
    }
    consumeTokenBudget(tokenBudget)
    tokens.push({ type: 'text', raw, text: raw })
    return tokens.length - 1
  }

  private resolveRulePriority(rule: InlineRule): number {
    if (rule.priority === undefined) return DEFAULT_CUSTOM_PRIORITY
    if (typeof rule.priority === 'number') {
      return Number.isFinite(rule.priority) ? rule.priority : DEFAULT_CUSTOM_PRIORITY
    }

    const separator = rule.priority.indexOf(':')
    const position = rule.priority.slice(0, separator)
    const targetName = rule.priority.slice(separator + 1)
    const target = INLINE_RULE_PRIORITIES[targetName]
    if (target === undefined) return DEFAULT_CUSTOM_PRIORITY
    return position === 'before' ? target + 1 : target - 1
  }

  /** Zero-closure dispatch when no custom inline rules are registered. */
  private tokenizeAtFast(
    source: string,
    cursor: number,
    char: number,
    references: ReadonlyMap<string, LinkReference>,
    linkScan: LinkScan,
    depth: number,
    workBudget: InlineWorkBudget,
    tokenBudget?: TokenBudget,
    allowExtendedAutolinks = true
  ): InlineResult | null {
    if (allowExtendedAutolinks && linkScan.emailLinks.size > 0) {
      const emailEnd = linkScan.emailLinks.get(cursor)
      if (emailEnd !== undefined) {
        consumeTokenBudget(tokenBudget)
        return this.gfmSupport!.emailLink(source, cursor, emailEnd)
      }
    }

    if (char === 92) { // '\'
      return this.tokenizeEscape(source.slice(cursor))
    }
    if (char === 96) { // '`'
      return this.tokenizeCode(source, cursor, linkScan)
    }
    if (char === 42 || char === 95) { // '*' or '_'
      let end = cursor + 1
      while (source.charCodeAt(end) === char) end++
      const raw = source.slice(cursor, end)
      return {
        token: { type: 'text', raw, text: raw },
        raw,
        delimiter: {
          start: cursor,
          length: raw.length,
          char: char === 42 ? '*' : '_',
          ...delimiterFlags(source, cursor, raw.length),
        },
      }
    }
    if (char === 126 && this.gfmSupport) { // '~'
      return this.gfmSupport.tokenizeDelete(source, cursor, linkScan.tildeClosers,
        text => this.tokenizeInternal(text, references, depth + 1, workBudget, tokenBudget, allowExtendedAutolinks))
    }
    if (char === 33 || char === 91) { // '!' or '['
      return this.tokenizeLink(source, cursor, references, linkScan, depth, workBudget, tokenBudget)
    }
    if (char === 60) { // '<'
      const angle = this.tokenizeAngleAutolink(source.slice(cursor), tokenBudget)
      if (angle) return angle
      if (this.inlineOptions.allowHtml) {
        return this.tokenizeHtml(source, cursor, linkScan)
      }
      return null
    }
    if (
      (char === 32 && source.charCodeAt(cursor + 1) === 32)
      || (char === 10 && this.inlineOptions.breaks)
    ) {
      const br = this.tokenizeBr(source, cursor, linkScan)
      if (br) return br
    }

    const gfm = this.gfmSupport
    if (
      allowExtendedAutolinks
      && gfm
      && (char === 104 || char === 119 || char === 102 || char === 72 || char === 87 || char === 70)
      && startsWithAutolinkPrefix(source, cursor, source.length)
    ) {
      const autolink = gfm.tokenizeAutolink(source.slice(cursor))
      if (autolink) {
        consumeTokenBudget(tokenBudget)
        return autolink
      }
    }

    if (char >= 128 || PLAIN_TEXT_STOP[char] === 0) {
      const limit = linkScan.emailStarts.length > 0
        ? (() => {
            const nextEmail = this.findPosition(linkScan.emailStarts, cursor + 1)
            return nextEmail < 0 ? source.length : nextEmail
          })()
        : source.length
      const end = scanPlainTextEnd(source, cursor, limit, allowExtendedAutolinks && gfm !== undefined)
      if (end > cursor) {
        const raw = cursor === 0 && end === source.length ? source : source.slice(cursor, end)
        return {
          token: { type: 'text', raw, text: decodeEntities(raw) },
          raw,
        }
      }
    }

    return null
  }

  private tokenizeAt(
    source: string,
    cursor: number,
    char: number,
    references: ReadonlyMap<string, LinkReference>,
    linkScan: LinkScan,
    depth: number,
    workBudget: InlineWorkBudget,
    tokenBudget?: TokenBudget,
    allowExtendedAutolinks = true
  ): InlineResult | null {
    const customRules = this.getCustomRules(char)
    let customIndex = 0
    let remaining: string | undefined
    const src = (): string => (remaining ??= source.slice(cursor))

    const tryCustomBefore = (priority: number): InlineResult | null => {
      while (customIndex < customRules.length && customRules[customIndex].priority > priority) {
        const candidate = customRules[customIndex++]
        const result = candidate.rule.tokenize(src())
        if (result) {
          this.assertProgress(candidate.rule.name, source, cursor, result.raw)
          // The caller charges the token itself; its children count too, so
          // discarding it releases what was charged.
          chargeCustomToken(result.token, this.document!, tokenBudget)
          return { ...result, custom: true }
        }
      }
      return null
    }

    const tryBuiltin = (priority: number, tokenize: () => InlineResult | null): InlineResult | null => (
      tryCustomBefore(priority) || tokenize()
    )

    let result: InlineResult | null = null

    if (allowExtendedAutolinks && linkScan.emailLinks.has(cursor)) {
      result = tryBuiltin(INLINE_RULE_PRIORITIES['autolink'], () => {
        consumeTokenBudget(tokenBudget)
        return this.gfmSupport!.emailLink(source, cursor, linkScan.emailLinks.get(cursor)!)
      })
      if (result) return result
    }

    if (char === 92) {
      result = tryBuiltin(INLINE_RULE_PRIORITIES['escape'], () => this.tokenizeEscape(src()))
    } else if (char === 96) {
      result = tryBuiltin(
        INLINE_RULE_PRIORITIES['code'],
        () => this.tokenizeCode(source, cursor, linkScan)
      )
    } else if (char === 42 || char === 95) {
      let end = cursor + 1
      while (source.charCodeAt(end) === char) end++
      const priority = end - cursor >= 2 ? INLINE_RULE_PRIORITIES['strong'] : INLINE_RULE_PRIORITIES['em']
      result = tryBuiltin(priority, () => {
        const raw = source.slice(cursor, end)
        return { token: { type: 'text', raw, text: raw }, raw,
          delimiter: { start: cursor, length: raw.length, char: raw[0], ...delimiterFlags(source, cursor, raw.length) } }
      })
    } else if (char === 126 && this.gfmSupport) {
      result = tryBuiltin(
        INLINE_RULE_PRIORITIES['del'],
        () => this.gfmSupport!.tokenizeDelete(source, cursor, linkScan.tildeClosers,
          text => this.tokenizeInternal(text, references, depth + 1, workBudget, tokenBudget, allowExtendedAutolinks))
      )
    } else if (char === 33 || char === 91) {
      result = tryBuiltin(
        INLINE_RULE_PRIORITIES['link'],
        () => this.tokenizeLink(
          source, cursor, references, linkScan, depth, workBudget, tokenBudget
        )
      )
    } else if (char === 60) {
      result = tryBuiltin(
        INLINE_RULE_PRIORITIES['angleAutolink'],
        () => this.tokenizeAngleAutolink(src(), tokenBudget)
      )
      if (!result && this.inlineOptions.allowHtml) {
        result = tryBuiltin(
          INLINE_RULE_PRIORITIES['html'],
          () => this.tokenizeHtml(source, cursor, linkScan)
        )
      }
    } else if (
      (char === 32 && source.charCodeAt(cursor + 1) === 32)
      || (char === 10 && this.inlineOptions.breaks)
    ) {
      result = tryBuiltin(
        INLINE_RULE_PRIORITIES['br'],
        () => this.tokenizeBr(source, cursor, linkScan)
      )
    }
    if (result) return result

    if (
      allowExtendedAutolinks && this.gfmSupport?.isAutolinkStart(char)
    ) {
      result = tryBuiltin(
        INLINE_RULE_PRIORITIES['autolink'],
        () => {
          const autolink = this.gfmSupport?.tokenizeAutolink(src()) ?? null
          if (autolink) consumeTokenBudget(tokenBudget)
          return autolink
        }
      )
      if (result) return result
    }

    if (!'*_`[<\n\\!~'.includes(source[cursor])) {
      result = tryBuiltin(INLINE_RULE_PRIORITIES['text'], () => {
        const nextEmail = this.findPosition(linkScan.emailStarts, cursor + 1)
        return this.tokenizeText(nextEmail < 0 ? src() : source.slice(cursor, nextEmail))
      })
      if (result) return result
    } else {
      result = tryCustomBefore(INLINE_RULE_PRIORITIES['text'])
      if (result) return result
    }

    // Rules ranked after text, charged and marked as the others are.
    return tryCustomBefore(-Infinity)
  }

  private getCustomRules(char: number): ResolvedInlineRule[] {
    const charRules = this.customCharMap.get(char) ?? []
    if (charRules.length === 0) return this.customGeneralRules
    return charRules
  }

  private assertProgress(ruleName: string, src: string, cursor: number, raw: string): void {
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new TypeError(`Inline rule "${ruleName}" must consume a non-empty prefix`)
    }
    if (!src.startsWith(raw, cursor)) {
      throw new TypeError(`Inline rule "${ruleName}" returned raw text that is not a source prefix`)
    }
  }

  private createLinkScan(src: string, allowExtendedAutolinks: boolean): LinkScan {
    const flags = scanIndexedSyntaxFlags(src)
    const hasEmailCandidate = allowExtendedAutolinks && this.gfmSupport !== undefined && (flags & HAS_AT) !== 0
    const needsBreaks = this.inlineOptions.breaks === true && (flags & HAS_NEWLINE) !== 0
    const needsHtml = this.inlineOptions.allowHtml === true && (flags & HAS_ANGLE) !== 0
    const hasTilde = this.gfmSupport !== undefined && (flags & HAS_TILDE) !== 0
    const hasBacktick = (flags & HAS_BACKTICK) !== 0
    const hasBracket = (flags & HAS_BRACKET) !== 0
    const hasAngle = (flags & HAS_ANGLE) !== 0

    if (!hasBacktick && !hasBracket && !hasAngle && !hasTilde && !needsBreaks && !hasEmailCandidate) {
      return EMPTY_LINK_SCAN
    }

    // Fast path: tilde-only inputs (e.g. GFM strikethrough without links/code/HTML/emails)
    if (hasTilde && !hasBacktick && !hasBracket && !hasAngle && !needsBreaks && !hasEmailCandidate) {
      const tildeClosers: number[][] = [[], [], []]
      let escaped = false
      const gfm = this.gfmSupport!
      for (let index = 0; index < src.length; index++) {
        const c = src.charCodeAt(index)
        if (escaped) {
          escaped = false
        } else if (c === 92) {
          escaped = true
        } else if (c === 126) {
          const tildeLength = gfm.isTildeCloser(src, index)
          if (tildeLength) tildeClosers[tildeLength].push(index)
        }
      }
      return {
        ...EMPTY_LINK_SCAN,
        tildeClosers,
      }
    }

    // Fast path: backtick-only inputs (inline code without links/tildes/HTML/emails)
    if (hasBacktick && !hasBracket && !hasAngle && !hasTilde && !needsBreaks && !hasEmailCandidate) {
      const backtickRuns: DelimiterRun[] = []
      const backtickClosers = new Map<number, DelimiterRun[]>()
      for (let index = 0; index < src.length; index++) {
        if (src.charCodeAt(index) === 96) {
          this.indexBacktickRun(src, index, backtickRuns, backtickClosers)
          index += backtickRuns[backtickRuns.length - 1].length - 1
        }
      }
      return {
        ...EMPTY_LINK_SCAN,
        backtickRuns,
        backtickClosers,
      }
    }

    const closingBrackets: number[] = hasBracket ? [] : EMPTY_LINK_SCAN.closingBrackets
    const matchingBrackets = hasBracket ? new Map<number, number>() : EMPTY_LINK_SCAN.matchingBrackets
    const bracketStack: number[] | undefined = hasBracket ? [] : undefined
    let protectedUntil = 0
    let openingAngles: number[] = EMPTY_LINK_SCAN.openingAngles
    let closingAngles: number[] = EMPTY_LINK_SCAN.closingAngles
    let whitespaces: number[] = EMPTY_LINK_SCAN.whitespaces
    let doubleQuotes: number[] = EMPTY_LINK_SCAN.doubleQuotes
    let singleQuotes: number[] = EMPTY_LINK_SCAN.singleQuotes
    let matchingParentheses = EMPTY_LINK_SCAN.matchingParentheses
    let parenthesisStack: number[] | undefined
    const tildeClosers: number[][] = hasTilde ? [[], [], []] : EMPTY_LINK_SCAN.tildeClosers
    const emailLinks = hasEmailCandidate ? this.gfmSupport!.emailLinks(src) : EMPTY_LINK_SCAN.emailLinks
    const emailStarts = emailLinks.size > 0 ? [...emailLinks.keys()] : EMPTY_LINK_SCAN.emailStarts
    const backtickRuns: DelimiterRun[] = hasBacktick ? [] : EMPTY_LINK_SCAN.backtickRuns
    const backtickClosers = hasBacktick ? new Map<number, DelimiterRun[]>() : EMPTY_LINK_SCAN.backtickClosers
    const htmlClosingAngles: number[] = needsHtml ? [] : EMPTY_LINK_SCAN.htmlClosingAngles
    const htmlComments: number[] = needsHtml ? [] : EMPTY_LINK_SCAN.htmlComments
    const htmlInstructions: number[] = needsHtml ? [] : EMPTY_LINK_SCAN.htmlInstructions
    const htmlCdata: number[] = needsHtml ? [] : EMPTY_LINK_SCAN.htmlCdata
    if (needsHtml) {
      for (let index = 0; index < src.length; index++) {
        if (src.charCodeAt(index) !== 62) continue
        htmlClosingAngles.push(index)
        if (src.slice(index - 2, index) === '--') htmlComments.push(index - 2)
        if (src.charCodeAt(index - 1) === 63) htmlInstructions.push(index - 1)
        if (src.slice(index - 2, index) === ']]') htmlCdata.push(index - 2)
      }
    }
    const lineBreaks: number[] = needsHtml ? [] : EMPTY_LINK_SCAN.lineBreaks
    let lastNonWhitespace = -1
    let parenthesisBalance = EMPTY_LINK_SCAN.parenthesisBalance
    let trackDirectSyntax = false
    let escaped = false

    if (hasBacktick) {
      for (let index = 0; index < src.length; index++) {
        if (src.charCodeAt(index) === 96) {
          this.indexBacktickRun(src, index, backtickRuns, backtickClosers)
          index += backtickRuns[backtickRuns.length - 1].length - 1
        }
      }
    }
    const trackBreaks = this.inlineOptions.breaks === true
    const gfm = this.gfmSupport
    for (let index = 0; index < src.length; index++) {
      const char = src.charCodeAt(index)
      if (trackBreaks && !/\s/.test(src[index])) lastNonWhitespace = index
      if (needsHtml && char === 10) lineBreaks.push(index)
      if (trackDirectSyntax) {
        parenthesisBalance[index + 1] = parenthesisBalance[index]
        if (InlineTokenizerBase.isWhitespace(char)) {
          if (whitespaces === EMPTY_LINK_SCAN.whitespaces) whitespaces = []
          whitespaces.push(index)
        }
      }

      if (escaped) {
        escaped = false
      } else if (char === 92) {
        escaped = true
      } else {
        if (index >= protectedUntil) {
          if (char === 126 && gfm) {
            const tildeLength = gfm.isTildeCloser(src, index)
            if (tildeLength) tildeClosers[tildeLength].push(index)
          } else if (char === 96) {
            const run = this.findContainingDelimiterRun(backtickRuns, index)!
            const length = run.start + run.length - index
            const close = this.findDelimiterRun(backtickClosers.get(length) ?? [], run.start + run.length + 1)
            protectedUntil = close ? close.start + close.length : run.start + run.length
          } else if (char === 60) {
            const slice = src.slice(index)
            const angle = PATTERNS.angleUri.exec(slice) ?? PATTERNS.angleEmail.exec(slice)
            const tag = needsHtml ? this.tokenizeHtml(src, index, { htmlClosingAngles, htmlComments, htmlInstructions, htmlCdata, lineBreaks } as LinkScan) : null
            protectedUntil = index + (angle?.[0].length ?? tag?.raw.length ?? 0)
          } else if (char === 91) bracketStack!.push(index)
          else if (char === 93) {
            const open = bracketStack!.pop()
            if (open !== undefined) matchingBrackets.set(open, index)
          }
        }
        if (char === 93) {
          if (index >= protectedUntil) closingBrackets.push(index)
          if (!trackDirectSyntax && src.charCodeAt(index + 1) === 40) {
            trackDirectSyntax = true
            parenthesisBalance = new Int32Array(src.length + 1)
            matchingParentheses = new Map<number, number>()
            parenthesisStack = []
          }
        } else if (trackDirectSyntax) {
          if (char === 60) {
            if (openingAngles === EMPTY_LINK_SCAN.openingAngles) openingAngles = []
            openingAngles.push(index)
          } else if (char === 62) {
            if (closingAngles === EMPTY_LINK_SCAN.closingAngles) closingAngles = []
            closingAngles.push(index)
          } else if (char === 34) {
            if (doubleQuotes === EMPTY_LINK_SCAN.doubleQuotes) doubleQuotes = []
            doubleQuotes.push(index)
          } else if (char === 39) {
            if (singleQuotes === EMPTY_LINK_SCAN.singleQuotes) singleQuotes = []
            singleQuotes.push(index)
          } else if (char === 40) {
            parenthesisStack!.push(index)
            parenthesisBalance[index + 1]++
          } else if (char === 41) {
            const opening = parenthesisStack!.pop()
            if (opening !== undefined) matchingParentheses.set(opening, index)
            parenthesisBalance[index + 1]--
          }
        }
      }
    }

    return {
      closingBrackets,
      matchingBrackets,
      openingAngles,
      closingAngles,
      whitespaces,
      doubleQuotes,
      singleQuotes,
      matchingParentheses,
      parenthesisBalance,
      destinations: hasBracket ? new Map() : EMPTY_LINK_SCAN.destinations,
      tildeClosers,
      emailLinks,
      emailStarts,
      backtickRuns,
      backtickClosers,
      htmlClosingAngles,
      htmlComments,
      htmlInstructions,
      htmlCdata,
      lineBreaks,
      lastNonWhitespace,
    }
  }

  private indexBacktickRun(
    src: string,
    start: number,
    runs: DelimiterRun[],
    runsByLength: Map<number, DelimiterRun[]>
  ): void {
    let end = start + 1
    while (src.charCodeAt(end) === 96) end++
    const run = { start, length: end - start }
    runs.push(run)

    const matchingLength = runsByLength.get(run.length)
    if (matchingLength) matchingLength.push(run)
    else runsByLength.set(run.length, [run])
  }

  private findPosition(positions: number[], minimum: number): number {
    let low = 0
    let high = positions.length

    while (low < high) {
      const middle = low + Math.floor((high - low) / 2)
      if (positions[middle] < minimum) low = middle + 1
      else high = middle
    }

    return positions[low] ?? -1
  }

  private findDelimiterRun(runs: DelimiterRun[], minimum: number): DelimiterRun | null {
    let low = 0
    let high = runs.length

    while (low < high) {
      const middle = low + Math.floor((high - low) / 2)
      if (runs[middle].start < minimum) low = middle + 1
      else high = middle
    }

    return runs[low] ?? null
  }

  private findContainingDelimiterRun(
    runs: DelimiterRun[],
    position: number
  ): DelimiterRun | null {
    let low = 0
    let high = runs.length

    while (low < high) {
      const middle = low + Math.floor((high - low) / 2)
      if (runs[middle].start <= position) low = middle + 1
      else high = middle
    }

    const run = runs[low - 1]
    return run && run.start + run.length > position ? run : null
  }

  /**
   * Tokenize escape sequence
   */
  private tokenizeEscape(src: string): { token: InlineToken; raw: string } | null {
    if (src.startsWith('\\\n')) return { token: { type: 'br', raw: '\\\n' }, raw: '\\\n' }
    const match = PATTERNS.escape.exec(src)
    if (!match) return null

    const raw = match[0]
    const text = match[1]

    return {
      token: {
        type: 'text',
        raw,
        text,
      },
      raw,
    }
  }

  /**
   * Tokenize inline code
   */
  private tokenizeCode(
    source: string,
    cursor: number,
    linkScan: LinkScan
  ): { token: InlineToken; raw: string } | null {
    const openingRun = this.findContainingDelimiterRun(linkScan.backtickRuns, cursor)
    if (!openingRun) return null

    const delimiterLength = openingRun.start + openingRun.length - cursor
    const matchingRuns = linkScan.backtickClosers.get(delimiterLength) ?? []
    const closingRun = this.findDelimiterRun(
      matchingRuns,
      openingRun.start + openingRun.length + 1
    )
    if (!closingRun) {
      const raw = source.slice(cursor, openingRun.start + openingRun.length)
      return { token: { type: 'text', raw, text: raw }, raw }
    }

    const raw = source.slice(cursor, closingRun.start + delimiterLength)
    let text = source
      .slice(openingRun.start + openingRun.length, closingRun.start)
      .replace(/\r?\n/g, ' ')
    if (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text)) {
      text = text.slice(1, -1)
    }

    return {
      token: {
        type: 'code',
        raw,
        text,
      },
      raw,
    }
  }

  /** Tokenize CommonMark URI and email autolinks enclosed in angle brackets. */
  private tokenizeAngleAutolink(
    src: string,
    tokenBudget?: TokenBudget
  ): InlineResult | null {
    const uri = PATTERNS.angleUri.exec(src)
    const email = uri ? null : PATTERNS.angleEmail.exec(src)
    const match = uri ?? email
    if (!match) return null

    const raw = match[0]
    const text = match[1]
    let href = email ? `mailto:${text}` : text
    if (!email) {
      try {
        href = encodeURI(href)
      } catch {
        // A lone surrogate cannot be URI-encoded. The renderer still escapes it.
      }
    }

    consumeTokenBudget(tokenBudget)
    return {
      token: {
        type: 'link',
        raw,
        href,
        text,
        tokens: [{ type: 'text', raw: text, text }],
      },
      raw,
    }
  }

  /**
   * Tokenize link or image
   */
  private tokenizeLink(
    src: string,
    cursor: number,
    references: ReadonlyMap<string, LinkReference>,
    linkScan: LinkScan,
    depth: number,
    workBudget: InlineWorkBudget,
    tokenBudget?: TokenBudget
  ): { token: InlineToken; raw: string } | null {
    const isImage = src.charCodeAt(cursor) === 33
    const openBracket = cursor + (isImage ? 1 : 0)
    if (src.charCodeAt(openBracket) !== 91) return null

    const closingBracket = linkScan.matchingBrackets.get(openBracket) ?? -1
    if (closingBracket === -1) return null

    const text = src.slice(openBracket + 1, closingBracket)
    if (src.charCodeAt(closingBracket + 1) !== 40) {
      return this.tokenizeReferenceLink(
        src,
        cursor,
        closingBracket,
        text,
        isImage,
        references,
        linkScan,
        depth,
        workBudget,
        tokenBudget
      )
    }

    let destination = linkScan.destinations.get(closingBracket)
    if (destination === undefined) {
      destination = this.parseLinkDestination(src, closingBracket + 2, linkScan)
      linkScan.destinations.set(closingBracket, destination)
    }
    if (!destination) return this.tokenizeReferenceLink(
      src, cursor, closingBracket, text, isImage, references, linkScan, depth, workBudget, tokenBudget
    )

    const raw = src.slice(cursor, destination.end)
    const { href, title } = destination

    if (isImage) {
      const children = this.tokenizeInternal(text, references, depth + 1, workBudget, tokenBudget)
      return { token: this.withAltText({ type: 'image', raw, href, title, text: '' }, children, tokenBudget), raw }
    }

    // Recursively tokenize link text
    const tokens = this.tokenizeInternal(
      text, references, depth + 1, workBudget, tokenBudget, false
    )

    if (this.containsLink(tokens)) {
      this.release(tokens, tokenBudget)
      return null
    }
    return {
      token: {
        type: 'link',
        raw,
        href,
        title,
        text,
        tokens,
      },
      raw,
    }
  }

  private tokenizeReferenceLink(
    src: string,
    cursor: number,
    closingBracket: number,
    text: string,
    isImage: boolean,
    references: ReadonlyMap<string, LinkReference>,
    linkScan: LinkScan,
    depth: number,
    workBudget: InlineWorkBudget,
    tokenBudget?: TokenBudget
  ): { token: InlineToken; raw: string } | null {
    if (!text || text.length > 999) return null

    let end = closingBracket + 1
    let label = text
    if (src.charCodeAt(end) === 91) {
      const explicitClosingBracket = linkScan.matchingBrackets.get(end) ?? -1
      if (explicitClosingBracket === -1) return null

      const explicitLabel = src.slice(end + 1, explicitClosingBracket)
      if (explicitLabel.length > 999 || /(^|[^\\])\[/.test(explicitLabel)) return null
      if (explicitLabel) label = explicitLabel
      end = explicitClosingBracket + 1
    }

    const reference = references.get(InlineTokenizerBase.normalizeReferenceLabel(label))
    if (!reference) return null

    const raw = src.slice(cursor, end)
    if (isImage) {
      const children = this.tokenizeInternal(text, references, depth + 1, workBudget, tokenBudget)
      return {
        token: this.withAltText({ type: 'image', raw, text: '', href: reference.href, title: reference.title }, children, tokenBudget),
        raw,
      }
    }

    const tokens = this.tokenizeInternal(text, references, depth + 1, workBudget, tokenBudget, false)
    if (this.containsLink(tokens)) {
      this.release(tokens, tokenBudget)
      return null
    }
    return {
      token: {
        type: 'link',
        raw,
        text,
        href: reference.href,
        title: reference.title,
        tokens,
      },
      raw,
    }
  }

  /**
   * Returns what the tokens of text the result doesn't keep were charged: an
   * image's alt text becomes a string, and link text holding a link isn't a
   * link. A custom rule's token returns the descendants its measure gives,
   * and an image built here its alt text.
   */
  private release(tokens: InlineToken[], tokenBudget?: TokenBudget): void {
    const document = this.document
    // Nothing to return without a budget or measured rule tokens.
    if (!tokenBudget && !document?.custom) return
    let count = 0
    let custom = 0
    let altText = 0
    const pending = [tokens]
    while (pending.length > 0) {
      const level = pending.pop()!
      count += level.length
      for (const token of level) {
        const measure = document?.custom ? document.measures.get(token) : undefined
        if (measure) {
          count += measure.nodes
          if (rendersChildren(token)) custom += measure.containers
          continue
        }
        const image = document?.custom ? document.images.get(token) : undefined
        if (image !== undefined) {
          altText += image
          document!.images.delete(token)
        }
        if ('tokens' in token) pending.push(token.tokens)
      }
    }
    releaseTokenBudget(tokenBudget, count)
    if (document) {
      releaseTokenBudget(document.nodes, custom)
      document.altText -= altText
    }
  }

  private containsLink(tokens: InlineToken[]): boolean {
    const doc = this.document
    const hasCustom = doc?.custom === true
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (hasCustom) {
        const measure = doc!.measures.get(token)
        if (measure) {
          if (measure.link) return true
          continue
        }
      }
      if (token.type === 'link' || ('tokens' in token && this.containsLink(token.tokens))) {
        return true
      }
    }
    return false
  }

  /**
   * Gives an image the text of its children as alt text, and returns the
   * children's charge. Custom text in it counts against the output limit
   * while the image is kept, known from the measures of rule tokens, and of
   * inner images before they are released, before any of it is built. Alt
   * text from the Markdown itself is bounded by the Markdown.
   */
  private withAltText(image: ImageToken, children: InlineToken[], tokenBudget?: TokenBudget): ImageToken {
    const document = this.document
    const hasCustom = document?.custom === true
    let custom = 0
    if (hasCustom) {
      const customLength = (tokens: InlineToken[]): number => {
        let length = 0
        for (const token of tokens) {
          if (!('tokens' in token)) {
            length += document!.images.get(token) ?? 0
            continue
          }
          const measure = document!.measures.get(token)
          length += measure ? measure.text : customLength(token.tokens)
        }
        return length
      }
      custom = customLength(children)
    }
    this.release(children, tokenBudget)
    if (document) keepAltText(document, custom)
    // Link text tokenized again builds this again, so long pieces, such as a
    // rule token's text, are shared by concatenation rather than copied each
    // time, and runs of short ones are joined.
    const pieces: string[] = []
    let count = 0
    let shared = ''
    const collect = (tokens: InlineToken[]): void => {
      for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index]!
        if ('tokens' in token) {
          if (!hasCustom || document!.measures.get(token)?.text !== 0) collect(token.tokens)
          continue
        }
        const value: unknown = token.type === 'br' ? '\n' : (token as { text?: unknown }).text
        const piece = typeof value === 'string' ? value : leafText(token)
        if (piece.length < SHARED_PIECE_LENGTH) {
          pieces[count++] = piece
        } else {
          if (count > 0) {
            pieces.length = count
            shared += pieces.join('')
            count = 0
          }
          shared += piece
        }
      }
    }
    collect(children)
    pieces.length = count
    image.text = count > 0 ? shared + pieces.join('') : shared
    if (custom > 0 && document) document.images.set(image, custom)
    return image
  }

  private parseLinkDestination(
    src: string,
    start: number,
    linkScan: LinkScan
  ): ParsedLinkDestination | null {
    let cursor = start
    while (InlineTokenizerBase.isWhitespace(src.charCodeAt(cursor))) cursor++
    const destinationStart = cursor
    let href = ''

    if (src.charCodeAt(cursor) === 60) {
      const hrefStart = cursor + 1
      const hrefEnd = this.findPosition(linkScan.closingAngles, hrefStart)
      if (hrefEnd === -1) return null

      const nestedOpening = this.findPosition(linkScan.openingAngles, hrefStart)
      if (nestedOpening !== -1 && nestedOpening < hrefEnd) return null

      if (src.slice(hrefStart, hrefEnd).includes('\n')) return null

      href = src.slice(hrefStart, hrefEnd)
      cursor = hrefEnd + 1
    } else {
      const outerOpening = start - 1
      const outerClosing = linkScan.matchingParentheses.get(outerOpening)
      const whitespace = this.findPosition(linkScan.whitespaces, destinationStart)

      if (
        outerClosing !== undefined
        && (whitespace === -1 || outerClosing < whitespace)
      ) {
        href = normalizeDestination(src.slice(destinationStart, outerClosing))
        return { end: outerClosing + 1, href }
      }

      if (whitespace === -1) return null
      const balance = (
        linkScan.parenthesisBalance[whitespace]
        - linkScan.parenthesisBalance[destinationStart]
      )
      if (balance !== 0) return null

      href = src.slice(destinationStart, whitespace)
      cursor = whitespace
    }

    href = normalizeDestination(href)
    if (src.charCodeAt(cursor) === 41) return { end: cursor + 1, href }
    if (!InlineTokenizerBase.isWhitespace(src.charCodeAt(cursor))) return null

    while (InlineTokenizerBase.isWhitespace(src.charCodeAt(cursor))) cursor++
    if (src.charCodeAt(cursor) === 41) return { end: cursor + 1, href }

    const titleOpener = src[cursor]
    if (titleOpener !== '"' && titleOpener !== "'" && titleOpener !== '(') return null

    const titleStart = ++cursor
    const titleEnd = titleOpener === '"'
      ? this.findPosition(linkScan.doubleQuotes, titleStart)
      : titleOpener === "'"
        ? this.findPosition(linkScan.singleQuotes, titleStart)
        : linkScan.matchingParentheses.get(titleStart - 1) ?? -1
    if (titleEnd === -1) return null

    const title = decodeMarkdown(src.slice(titleStart, titleEnd))
    cursor = titleEnd + 1
    while (InlineTokenizerBase.isWhitespace(src.charCodeAt(cursor))) cursor++
    if (src.charCodeAt(cursor) !== 41) return null

    return { end: cursor + 1, href, title }
  }

  private static isWhitespace(char: number): boolean {
    return char === 32 || char === 9 || char === 10 || char === 13
  }

  private tokenizeHtml(
    source: string,
    cursor: number,
    linkScan: LinkScan
  ): { token: InlineToken; raw: string } | null {
    let end = -1
    if (source.startsWith('<!--', cursor)) {
      if (source.startsWith('<!-->', cursor)) end = cursor + 5
      else if (source.startsWith('<!--->', cursor)) end = cursor + 6
      else {
        const closing = this.findPosition(linkScan.htmlComments, cursor + 4)
        if (closing >= 0) end = closing + 3
      }
    } else if (source.startsWith('<?', cursor)) {
      const closing = this.findPosition(linkScan.htmlInstructions, cursor + 2)
      if (closing >= 0) end = closing + 2
    } else if (source.startsWith('<![CDATA[', cursor)) {
      const closing = this.findPosition(linkScan.htmlCdata, cursor + 9)
      if (closing >= 0) end = closing + 3
    } else if (/^<![A-Z]+[ \t\n]/.test(source.slice(cursor))) {
      const closing = this.findPosition(linkScan.htmlClosingAngles, cursor + 2)
      if (closing >= 0) end = closing + 1
    } else end = htmlTagEnd(source, cursor)
    if (end < 0) return null

    const raw = source.slice(cursor, end)
    return { token: { type: 'html', raw, text: raw }, raw }
  }

  static normalizeReferenceLabel(label: string): string {
    return label.trim().replace(/\s+/g, ' ').toLowerCase().toUpperCase().toLowerCase()
  }

  /**
   * Tokenize line break
   * Supports both standard (two spaces + newline) and GFM breaks (bare newline)
   */
  private tokenizeBr(
    source: string,
    cursor: number,
    linkScan: LinkScan
  ): { token: InlineToken; raw: string } | null {
    // When breaks: true, a bare newline also produces <br>
    if (this.inlineOptions.breaks && source.charCodeAt(cursor) === 10) { // '\n'
      // Don't match if followed by only whitespace (end of block)
      if (linkScan.lastNonWhitespace <= cursor) return null
      return {
        token: { type: 'br', raw: '\n' },
        raw: '\n',
      }
    }

    const match = PATTERNS.br.exec(source.slice(cursor))
    if (!match) return null

    const raw = match[0]

    return {
      token: {
        type: 'br',
        raw,
      },
      raw,
    }
  }

  /**
   * Tokenize plain text
   * Uses instance textPattern which may exclude custom trigger chars
   */
  private tokenizeText(src: string): { token: InlineToken; raw: string } | null {
    const match = this.textPattern.exec(src)
    if (!match) return null

    const raw = match[0]
    const text = decodeEntities(raw)

    return {
      token: {
        type: 'text',
        raw,
        text,
      },
      raw,
    }
  }
}

/** Public inline tokenizer with GFM support enabled unless `gfm: false`. */
export class InlineTokenizer extends InlineTokenizerBase {
  constructor(customRules: InlineRule[] = [], options: InlineTokenizerOptions = {}) {
    super(customRules, { ...options, gfm: options.gfm !== false }, gfmInlineSupport)
  }
}
