import { describe, expect, it } from 'vitest'
import { createParser } from '../../src/index.js'
import { createParser as createSelectiveParser, MarkdownParser } from '../../src/core/parser.js'
import { heading, paragraph } from '../../src/blocks/index.js'
import { allBlockRules } from '../../src/blocks/rules.js'
import { escape, isSafeUrl, sanitizeUrl } from '../../src/utils/escape.js'
import { decodeEntities, decodeMarkdown, normalizeDestination } from '../../src/utils/markdown-text.js'
import { delimiterFlags } from '../../src/core/emphasis.js'
import type { BlockToken, MarkdownPlugin } from '../../src/core/types.js'

describe('fast-path parity and security boundaries', () => {
  it('preserves escape, isSafeUrl, and sanitizeUrl edge cases', () => {
    expect(escape('plain text without entities')).toBe('plain text without entities')
    expect(escape('<a href="x\'y">&</a>')).toBe('&lt;a href=&quot;x&#39;y&quot;&gt;&amp;&lt;/a&gt;')
    expect(escape(new String('a&b') as unknown as string)).toBe('a&amp;b')

    // Safe protocols (case-insensitive, with query/percent after scheme)
    expect(isSafeUrl('https://example.com/a?b=1&c=%20')).toBe(true)
    expect(isSafeUrl('HTTPS://EXAMPLE.COM')).toBe(true)
    expect(isSafeUrl('http://example.com')).toBe(true)
    expect(isSafeUrl('ftp://files.example.com')).toBe(true)
    expect(isSafeUrl('tel:+15551234567')).toBe(true)
    expect(isSafeUrl('mailto:user@example.com')).toBe(true)
    expect(isSafeUrl('/relative/path?x=1&y=2')).toBe(true)
    expect(isSafeUrl(':leading-colon')).toBe(true)
    expect(isSafeUrl('123:not-a-scheme')).toBe(true)
    expect(isSafeUrl('a_b:not-a-scheme')).toBe(true)

    // Unsafe protocols including obfuscated/entity/control-char forms
    expect(isSafeUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeUrl('JaVaScRiPt:alert(1)')).toBe(false)
    expect(isSafeUrl('vbscript:msgbox(1)')).toBe(false)
    expect(isSafeUrl('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isSafeUrl('java&#x09;script:alert(1)')).toBe(false)
    expect(isSafeUrl('javascript&colon;alert(1)')).toBe(false)
    expect(isSafeUrl('java\x00script:alert(1)')).toBe(false)
    expect(isSafeUrl('java%ef%bf%bdscript:alert(1)')).toBe(false)
    expect(isSafeUrl('  javascript:alert(1)')).toBe(false)

    expect(sanitizeUrl('https://example.com')).toBe('https://example.com')
    expect(sanitizeUrl('https://ex\x00ample.com')).toBe('https://example.com')
    expect(sanitizeUrl('java\x00script:alert(1)')).toBe('')
    expect(sanitizeUrl(new String('https://example.com') as unknown as string)).toBe('https://example.com')
  })

  it('preserves decodeEntities, decodeMarkdown, and normalizeDestination parity', () => {
    expect(decodeEntities('no entities here')).toBe('no entities here')
    expect(decodeEntities('a &amp; &#65; &#x42;')).toBe('a & A B')
    expect(decodeMarkdown('plain')).toBe('plain')
    expect(decodeMarkdown('\\*bold\\* &amp;')).toBe('*bold* &')
    expect(normalizeDestination('https://example.com/path?a=1&b=2')).toBe('https://example.com/path?a=1&b=2')
    expect(normalizeDestination('https://example.com/a b%20c%ZZ')).toBe('https://example.com/a%20b%20c%25ZZ')
    expect(normalizeDestination('javascript:alert(1)')).toBe('javascript:alert(1)')
  })

  it('matches Unicode regex flanking rules in delimiterFlags for all ASCII and Unicode neighbors', () => {
    for (let a = 0; a < 128; a++) {
      for (const b of [9, 10, 32, 33, 45, 48, 65, 95, 97, 126]) {
        const src = `${String.fromCharCode(a)}*${String.fromCharCode(b)}`
        const flags = delimiterFlags(src, 1, 1)
        const prev = String.fromCharCode(a)
        const next = String.fromCharCode(b)
        const bs = /\s/u.test(prev)
        const as = /\s/u.test(next)
        const bp = /[\p{P}\p{S}]/u.test(prev)
        const ap = /[\p{P}\p{S}]/u.test(next)
        const left = !as && (!ap || bs || bp)
        const right = !bs && (!bp || as || ap)
        expect(flags).toEqual({ open: left, close: right })
      }
    }
    // Non-ASCII surrogate pair and Unicode punctuation
    expect(delimiterFlags('😀*a*', 2, 1)).toEqual({ open: true, close: false })
    expect(delimiterFlags('「*a*」', 1, 1)).toEqual({ open: true, close: false })
  })

  it('still validates custom rules, tampered rules, transforms, and render() inputs', () => {
    const parser = createParser({ gfm: true })

    // Caller-provided cyclic token passed to render() must still be rejected
    const cyclic: BlockToken = { type: 'blockquote', raw: '>', tokens: [] }
    cyclic.tokens.push(cyclic)
    expect(() => parser.render([cyclic])).toThrow(TypeError)

    // Caller-provided raw HTML passed to render() when allowHtml: false must still be rejected
    expect(() => parser.render([{ type: 'html', raw: '<div>', text: '<div>' }])).toThrow(
      'Raw HTML tokens require allowHtml: true'
    )

    // Custom block rule emitting raw HTML when allowHtml: false must still be rejected
    const rawHtmlPlugin: MarkdownPlugin = (builder) => {
      builder.addBlockRule({
        name: 'custom-raw',
        priority: 1000,
        tokenize(src) {
          return { token: { type: 'html', raw: src, text: '<script>x</script>' }, raw: src }
        },
      })
    }
    expect(() => createParser({ plugins: [rawHtmlPlugin] }).parse('x')).toThrow(
      'Raw HTML tokens require allowHtml: true'
    )

    // Mutated copy of a built-in rule is treated as untrusted
    const tamperedParagraph = {
      ...paragraph,
      tokenize(src: string) {
        return { token: { type: 'html' as const, raw: src, text: '<b>x</b>' }, raw: src }
      },
    }
    expect(() => createSelectiveParser({ blocks: [heading, tamperedParagraph] }).parse('hello')).toThrow(
      'Raw HTML tokens require allowHtml: true'
    )

    // Mutating a built-in rule AFTER parser construction must invalidate trust (even in UGC mode)
    const mutableHeading = { ...heading }
    const origHeadingTokenize = heading.tokenize
    const ugcSelective = createSelectiveParser({ blocks: [heading], ugc: true })
    try {
      heading.tokenize = (src: string) => ({
        raw: src,
        token: { type: 'html', raw: src, text: '<b>marker</b>' },
      })
      expect(() => ugcSelective.parse('# test')).toThrow('Raw HTML tokens require allowHtml: true')
    } finally {
      heading.tokenize = origHeadingTokenize
    }
    expect(mutableHeading.name).toBe('heading')

    // Custom block rule returning a frozen token must not be mutated in place
    const frozenPlugin: MarkdownPlugin = (builder) => {
      builder.addBlockRule({
        name: 'frozen-para',
        priority: 1000,
        tokenize(src) {
          const token: BlockToken = Object.freeze({
            type: 'paragraph',
            raw: src,
            text: src.trim(),
            tokens: Object.freeze([]) as unknown as [],
          })
          return { raw: src, token }
        },
      })
    }
    expect(createParser({ plugins: [frozenPlugin] }).parse('hi *there*')).toBe('<p>hi <em>there</em></p>\n')

    // Subclass overriding render() must still be invoked by parse()
    class WrappingParser extends MarkdownParser {
      override render(tokens: BlockToken[]): string {
        return `<article>${super.render(tokens)}</article>`
      }
    }
    expect(new WrappingParser({}, allBlockRules).parse('hi')).toBe('<article><p>hi</p>\n</article>')

    // Custom starts() referencing `this.name` preserves rule receiver
    const receiverPlugin: MarkdownPlugin = (builder) => {
      builder.addBlockRule({
        name: 'custom-divider',
        priority: 760,
        starts(src) {
          return this.name === 'custom-divider' && src.startsWith('@@@')
        },
        tokenize(src) {
          if (!src.startsWith('@@@')) return null
          const nl = src.indexOf('\n')
          const raw = nl < 0 ? src : src.slice(0, nl + 1)
          return { raw, token: { type: 'hr', raw } }
        },
      })
    }
    expect(createParser({ plugins: [receiverPlugin] }).parse('para\n@@@\nnext')).toBe(
      '<p>para</p>\n<hr>\n<p>next</p>\n'
    )

    // Self-restoring rule returning a frozen paragraph token must not trigger in-place mutation
    const origParaTokenize = paragraph.tokenize
    const selfRestoringParser = createSelectiveParser({ blocks: [paragraph] })
    try {
      paragraph.tokenize = (src: string) => {
        paragraph.tokenize = origParaTokenize
        const token: BlockToken = Object.freeze({
          type: 'paragraph',
          raw: src,
          text: src.trim(),
          tokens: Object.freeze([]) as unknown as [],
        })
        return { raw: src, token }
      }
      expect(selfRestoringParser.parse('hello *world*')).toBe('<p>hello <em>world</em></p>\n')
    } finally {
      paragraph.tokenize = origParaTokenize
    }
  })

  it('does not mutate shared EMPTY_LINK_SCAN state when allowHtml is true without angle brackets', () => {
    const htmlParser = createParser({ allowHtml: true })
    for (let i = 0; i < 10; i++) {
      expect(htmlParser.parse('[x]\ny')).toBe('<p>[x]\ny</p>\n')
    }
  })

  it('handles GFM autolinks, nested lists, setext headings, tables, and HEAD edge cases consistently', () => {
    const gfm = createParser({ gfm: true })

    // GFM autolinks with punctuation, parens, entity suffixes, ftp://, and uppercase schemes
    expect(gfm.parse('Visit HTTPS://EXAMPLE.COM/path(1))?! and www.example.com/a&amp;. or ftp://files.example.com/x')).toBe(
      '<p>Visit <a href="HTTPS://EXAMPLE.COM/path(1)">HTTPS://EXAMPLE.COM/path(1)</a>)?! and <a href="http://www.example.com/a">www.example.com/a</a>&amp;. or <a href="ftp://files.example.com/x">ftp://files.example.com/x</a></p>\n'
    )

    // Parity edge cases against HEAD 51c2aa9
    expect(gfm.parse('www..')).toBe('<p><a href="www">www</a>..</p>\n')
    expect(gfm.parse('a\n01. b')).toBe('<p>a</p>\n<ol>\n<li>b</li>\n</ol>\n')
    expect(gfm.parse('a|b\n    -|-')).toBe('<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n</table>\n')
    expect(gfm.parse('# x\u2028y')).toBe('<p># x\u2028y</p>\n')
    expect(gfm.parse('\t\u00a0')).toBe('<p>\u00a0</p>\n')

    // Nested list with HR interruption and loose blank lines
    expect(gfm.parse('- a\n\n- b\n  - b1\n  - b2\n---\n- c')).toBe(
      '<ul>\n<li>\n<p>a</p>\n</li>\n<li>\n<p>b</p>\n<ul>\n<li>b1</li>\n<li>b2</li>\n</ul>\n</li>\n</ul>\n<hr>\n<ul>\n<li>c</li>\n</ul>\n'
    )

    // Multi-line setext heading vs plain paragraph followed by blank line
    expect(gfm.parse('line 1\nline 2\n===\n\nplain paragraph\n\nnext')).toBe(
      '<h1>line 1\nline 2</h1>\n<p>plain paragraph</p>\n<p>next</p>\n'
    )

    // Pipe line not followed by delimiter row stays a paragraph
    expect(gfm.parse('a | b\nc | d')).toBe('<p>a | b\nc | d</p>\n')
  })
})
