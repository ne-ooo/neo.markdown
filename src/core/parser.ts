/**
 * Main markdown parser
 */

import type {
  Parser,
  ParserOptions,
  BlockRule,
  BlockToken,
  InlineToken,
  ParagraphToken,
  HeadingToken,
  LinkReference,
  TableToken,
  HtmlSanitizer,
  SanitizerConfig,
  DocumentOptions,
  DocumentResult,
} from './types.js'
import { DocumentCollector } from './document-result.js'
import { Tokenizer } from './tokenizer.js'
import { InlineTokenizerBase } from './inline-tokenizer.js'
import {
  createInlineDocument, inlineDocumentSpent, respendInlineDocument, type InlineDocument, type InlineDocumentSpent,
} from './custom-tokens.js'
import { HtmlRenderer } from './renderer.js'
import { PluginBuilderImpl } from './plugin-builder.js'
import { buildSanitizerConfig, markSanitizerConfigStable } from './sanitizer.js'
import {
  consumeTokenBudget,
  createTokenBudget,
  MAX_UGC_TOKEN_COUNT,
  type TokenBudget,
} from './token-budget.js'
import { gfmInlineSupport, type GfmInlineSupport } from '../inline/gfm-support.js'
import { inlineTokenizerHasCustomRules, isTokenizerTrusted } from './builtin-rules.js'

const MAX_UGC_INPUT_LENGTH = 1_000_000
const MAX_UGC_OUTPUT_LENGTH = 20_000_000
const RAW_HTML_ERROR = 'Raw HTML tokens require allowHtml: true'
const HARD_MAX_RENDER_DEPTH = 256
const EMPTY_REFERENCES: ReadonlyMap<string, LinkReference> = /* @__PURE__ */ new Map()

/**
 * Markdown parser implementation
 */
/** Internal parser implementation with injectable optional inline syntax. */
export class MarkdownParserBase implements Parser {
  private options: ParserOptions
  private blockTokenizer: Tokenizer
  private inlineTokenizer: InlineTokenizerBase
  private inlineDocument: InlineDocument | undefined
  private renderer: HtmlRenderer
  private tokenTransforms: Array<(tokens: BlockToken[]) => BlockToken[]>
  private htmlTransforms: Array<(html: string) => string>
  private sanitizerConfig: SanitizerConfig | null
  private sanitizer: HtmlSanitizer | null
  private builder: PluginBuilderImpl
  private tokenLimitName: string

  constructor(
    options: ParserOptions = {},
    blockRules: BlockRule[] = options.blocks ?? [],
    inlineSupport?: GfmInlineSupport
  ) {
    // UGC mode is a security boundary, not a set of overridable defaults.
    const supplied = options ?? {}
    if (
      supplied.maxInputLength !== undefined
      && (!Number.isSafeInteger(supplied.maxInputLength) || supplied.maxInputLength < 0)
    ) {
      throw new TypeError('maxInputLength must be a non-negative safe integer')
    }
    if (
      supplied.maxOutputLength !== undefined
      && (!Number.isSafeInteger(supplied.maxOutputLength) || supplied.maxOutputLength < 0)
    ) {
      throw new TypeError('maxOutputLength must be a non-negative safe integer')
    }
    if (
      supplied.maxTokens !== undefined
      && (!Number.isSafeInteger(supplied.maxTokens) || supplied.maxTokens < 0)
    ) {
      throw new TypeError('maxTokens must be a non-negative safe integer')
    }

    const resolved = supplied.ugc
      ? {
          ...supplied,
          allowHtml: false,
          sanitize: true,
          safeLinks: true,
          ugc: true,
          maxInputLength: Math.min(
            supplied.maxInputLength ?? MAX_UGC_INPUT_LENGTH,
            MAX_UGC_INPUT_LENGTH
          ),
          maxOutputLength: Math.min(
            supplied.maxOutputLength ?? MAX_UGC_OUTPUT_LENGTH,
            MAX_UGC_OUTPUT_LENGTH
          ),
          maxTokens: Math.min(
            supplied.maxTokens ?? MAX_UGC_TOKEN_COUNT,
            MAX_UGC_TOKEN_COUNT
          ),
        }
      : supplied
    this.tokenLimitName = supplied.ugc
      && (supplied.maxTokens === undefined || supplied.maxTokens >= MAX_UGC_TOKEN_COUNT)
      ? 'UGC limit'
      : 'maxTokens'

    this.options = {
      allowHtml: false,
      sanitize: false,
      gfm: false,
      breaks: false,
      ...resolved,
    }

    this.renderer = new HtmlRenderer({
      filterHtml: this.options.gfm ? inlineSupport?.filterHtml : undefined,
      lazyImages: this.options.lazyImages,
      safeLinks: this.options.safeLinks,
    })

    // Apply user-provided renderer overrides (before plugins, so plugins can override further)
    if (this.options.renderer) {
      for (const [method, fn] of Object.entries(this.options.renderer)) {
        if (typeof fn === 'function') {
          ;(this.renderer as unknown as Record<string, unknown>)[method] = fn.bind(this.renderer)
        }
      }
    }

    // Process plugins
    const builder = new PluginBuilderImpl(this.renderer, this.options)
    this.builder = builder

    if (this.options.plugins) {
      for (const plugin of this.options.plugins) {
        plugin(builder)
      }
    }

    // Apply renderer overrides from plugins (after user overrides, plugins take precedence)
    if (builder.rendererOverrides.size > 0) {
      this.renderer.applyOverrides(builder.rendererOverrides)
    }

    this.renderer.setCodeBlockHooks([
      ...(this.options.renderCodeBlock ? [this.options.renderCodeBlock] : []),
      ...builder.codeBlockHooks,
    ])

    // Store transforms
    this.tokenTransforms = builder.tokenTransforms
    this.htmlTransforms = builder.htmlTransforms

    if (
      this.options.allowHtml
      && this.options.sanitize
      && typeof this.options.sanitizer !== 'function'
    ) {
      throw new TypeError(
        'HTML sanitization requires a sanitizer provider; import from "@lpm.dev/neo.markdown/sanitized"'
      )
    }

    this.sanitizer = this.options.allowHtml && this.options.sanitize
      ? this.options.sanitizer ?? null
      : null

    // Build sanitizer config if sanitization is enabled.
    this.sanitizerConfig = (this.options.allowHtml && this.options.sanitize)
      ? markSanitizerConfigStable(buildSanitizerConfig({
          allowedTags: this.options.allowedTags,
          allowedAttributes: this.options.allowedAttributes,
          allowStyle: this.options.allowStyle,
        }))
      : null

    // Create tokenizers with custom rules from plugins
    this.blockTokenizer = new Tokenizer(this.options, blockRules, builder.blockRules)
    this.inlineTokenizer = new InlineTokenizerBase(builder.inlineRules, {
      breaks: this.options.breaks,
      gfm: this.options.gfm,
      allowHtml: this.options.allowHtml,
      maxOutputLength: this.options.maxOutputLength,
    }, inlineSupport)
  }

  /**
   * Parse markdown to HTML
   *
   * @param markdown - Markdown source string
   * @returns HTML string
   */
  parse(markdown: string): string {
    if (this.render !== MarkdownParserBase.prototype.render) {
      return this.builder.withDocument(undefined, () => this.render(this.tokenize(markdown)))
    }
    const trustedBefore = isTokenizerTrusted(this.blockTokenizer)
      && !inlineTokenizerHasCustomRules(this.inlineTokenizer)
      && this.tokenTransforms.length === 0
      && this.tokenize === MarkdownParserBase.prototype.tokenize
      && this.tokenizeBlocks === MarkdownParserBase.prototype.tokenizeBlocks
      && this.tokenizeInline === MarkdownParserBase.prototype.tokenizeInline
    return this.builder.withDocument(undefined, () => {
      const tokens = this.tokenize(markdown)
      const trusted = trustedBefore && isTokenizerTrusted(this.blockTokenizer)
      return this.renderTokens(tokens, trusted)
    })
  }

  parseDocument(markdown: string, options?: DocumentOptions): DocumentResult {
    const document = new DocumentCollector(options)
    return this.builder.withDocument(document, () => document.finish(this.renderTokens(this.tokenize(markdown))))
  }

  renderDocument(tokens: BlockToken[], options?: DocumentOptions): DocumentResult {
    const document = new DocumentCollector(options)
    return this.builder.withDocument(document, () => document.finish(this.renderTokens(tokens)))
  }

  /**
   * Render tokens through the same transforms and security pipeline as parse().
   *
   * @param tokens - Array of block tokens
   * @returns HTML string
   */
  render(tokens: BlockToken[]): string {
    return this.builder.withDocument(undefined, () => this.renderTokens(tokens))
  }

  private renderTokens(tokens: BlockToken[], trusted = false): string {
    let transformedTokens = tokens

    if (!trusted) {
      // Validate caller-provided graphs before plugins can recursively walk or
      // clone them. Transformed output is validated again below.
      if (this.tokenTransforms.length > 0) {
        this.validateBlockTokens(tokens, 0, new Set<object>(), this.newTokenBudget())
      }

      // Apply token transforms from plugins
      for (const transform of this.tokenTransforms) {
        transformedTokens = transform(transformedTokens)
      }

      this.validateBlockTokens(transformedTokens, 0, new Set<object>(), this.newTokenBudget())

      if (!this.options.allowHtml) {
        this.assertNoRawHtmlBlocks(transformedTokens)
      }
    }

    const outputLimit = this.options.maxOutputLength
    let html = outputLimit === undefined
      ? this.renderer.renderBlock(transformedTokens)
      : this.renderer.withOutputLimit(outputLimit, () => this.renderer.renderBlock(transformedTokens))

    // Sanitize user-provided HTML before plugin transforms.
    // Plugins inject trusted HTML (buttons, scripts, wrappers) that must
    // not be stripped by the sanitizer.
    if (this.sanitizer && this.sanitizerConfig) {
      html = this.sanitizer(html, this.sanitizerConfig)
    }

    // Apply HTML transforms from plugins (after sanitization)
    for (const transform of this.htmlTransforms) {
      html = transform(html)
    }

    return html
  }

  /**
   * Tokenize markdown to block tokens
   *
   * @param markdown - Markdown source string
   * @returns Array of block tokens
   */
  tokenize(markdown: string): BlockToken[] {
    if (
      this.options.maxInputLength !== undefined
      && markdown.length > this.options.maxInputLength
    ) {
      throw new RangeError(
        `Markdown input length ${markdown.length} exceeds maxInputLength ${this.options.maxInputLength}`
      )
    }

    const tokenBudget = this.newTokenBudget()
    const trustedBefore = isTokenizerTrusted(this.blockTokenizer)
    const blockTokens = this.tokenizeBlocks(markdown, tokenBudget)
    const references = this.collectReferenceDefinitions(blockTokens) ?? EMPTY_REFERENCES
    const blockRulesTrusted = trustedBefore && isTokenizerTrusted(this.blockTokenizer)
    const hasCustomInline = inlineTokenizerHasCustomRules(this.inlineTokenizer)
    const canMutateInPlace = blockRulesTrusted
      && this.tokenizeBlocks === MarkdownParserBase.prototype.tokenizeBlocks

    let tokens: BlockToken[]
    if (!hasCustomInline && !this.inlineDocument && canMutateInPlace) {
      tokens = this.processInlineTokensInPlace(blockTokens, references, tokenBudget)
    } else {
      // Parse inline content recursively, with one set of allowances for the
      // document's custom inline tokens.
      const document = createInlineDocument(tokenBudget, this.options.maxOutputLength)
      const outerDocument = this.inlineDocument
      this.inlineDocument = document
      try {
        tokens = this.inlineTokenizer.withDocument(document, () => (
          canMutateInPlace
            ? this.processInlineTokensInPlace(blockTokens, references, tokenBudget)
            : this.processInlineTokens(blockTokens, references, tokenBudget)
        ))
      } finally {
        this.inlineDocument = outerDocument
      }
    }

    // Enforce the documented limit against the complete returned graph too.
    // This catches nested tokens synthesized directly by custom rules.
    const graphBudget = this.newTokenBudget()
    if (graphBudget) {
      this.validateBlockTokens(tokens, 0, new Set<object>(), graphBudget)
    }

    return tokens
  }

  /** A fresh budget for one pass over a document, or none without a limit. */
  private newTokenBudget(): TokenBudget | undefined {
    const limit = this.options.maxTokens
    return limit === undefined ? undefined : createTokenBudget(limit, this.tokenLimitName)
  }

  /** Internal extension point for dependency-aware block reuse. */
  protected tokenizeBlocks(markdown: string, tokenBudget?: TokenBudget): BlockToken[] {
    return this.blockTokenizer.tokenize(markdown, tokenBudget)
  }

  /** Resume built-in block rules at a normalized top-level boundary. */
  protected resumeBlocks(markdown: string, start: number, tokenBudget: TokenBudget | undefined,
    checkpoint: Parameters<Tokenizer['resume']>[3], continuations?: Parameters<Tokenizer['resume']>[4],
    work?: Parameters<Tokenizer['resume']>[5]): BlockToken[] {
    return this.blockTokenizer.resume(markdown, start, tokenBudget, checkpoint, continuations, work)
  }

  private collectReferenceDefinitions(
    tokens: BlockToken[],
    references?: Map<string, LinkReference>
  ): Map<string, LinkReference> | undefined {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token.type === 'definition') {
        if (token.label.length > 999) continue
        const label = InlineTokenizerBase.normalizeReferenceLabel(token.label)
        references ??= new Map<string, LinkReference>()
        if (!references.has(label)) {
          references.set(label, { href: token.href, title: token.title })
        }
      } else if (token.type === 'blockquote') {
        references = this.collectReferenceDefinitions(token.tokens, references)
      } else if (token.type === 'list') {
        const items = token.items
        for (let j = 0; j < items.length; j++) {
          references = this.collectReferenceDefinitions(items[j].tokens, references)
        }
      }
    }
    return references
  }

  /** Populate inline tokens directly on freshly created block tokens (zero cloning). */
  private processInlineTokensInPlace(
    tokens: BlockToken[],
    references: ReadonlyMap<string, LinkReference>,
    tokenBudget?: TokenBudget
  ): BlockToken[] {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token.type === 'paragraph' || token.type === 'heading') {
        token.tokens = this.tokenizeInline(token.text, references, tokenBudget)
      } else if (token.type === 'blockquote') {
        this.processInlineTokensInPlace(token.tokens, references, tokenBudget)
      } else if (token.type === 'list') {
        const items = token.items
        for (let j = 0; j < items.length; j++) {
          this.processInlineTokensInPlace(items[j].tokens, references, tokenBudget)
        }
      } else if (token.type === 'table') {
        const header = token.header
        for (let j = 0; j < header.length; j++) {
          header[j].tokens = this.tokenizeInline(header[j].text, references, tokenBudget)
        }
        const rows = token.rows
        for (let r = 0; r < rows.length; r++) {
          const row = rows[r]
          for (let c = 0; c < row.length; c++) {
            row[c].tokens = this.tokenizeInline(row[c].text, references, tokenBudget)
          }
        }
      }
    }
    return tokens
  }

  /**
   * Recursively process inline tokens for all block tokens
   *
   * @param tokens - Array of block tokens
   * @returns Array of block tokens with inline tokens processed
   */
  private processInlineTokens(
    tokens: BlockToken[],
    references: ReadonlyMap<string, LinkReference>,
    tokenBudget?: TokenBudget
  ): BlockToken[] {
    return tokens.map((token) => {
      if (token.type === 'paragraph') {
        return {
          ...token,
          tokens: this.tokenizeInline(token.text, references, tokenBudget),
        } as ParagraphToken
      }

      if (token.type === 'heading') {
        return {
          ...token,
          tokens: this.tokenizeInline(token.text, references, tokenBudget),
        } as HeadingToken
      }

      if (token.type === 'blockquote') {
        return {
          ...token,
          tokens: this.processInlineTokens(token.tokens, references, tokenBudget),
        }
      }

      if (token.type === 'list') {
        return {
          ...token,
          items: token.items.map((item) => ({
            ...item,
            tokens: this.processInlineTokens(item.tokens, references, tokenBudget),
          })),
        }
      }

      if (token.type === 'table') {
        return {
          ...token,
          header: token.header.map((cell) => ({
            ...cell,
            tokens: this.tokenizeInline(cell.text, references, tokenBudget),
          })),
          rows: token.rows.map((row) =>
            row.map((cell) => ({
              ...cell,
              tokens: this.tokenizeInline(cell.text, references, tokenBudget),
            }))
          ),
        } as TableToken
      }

      return token
    })
  }

  /** Internal extension point: what the document's custom inline tokens and images have spent so far. */
  protected inlineDocumentSpent(): InlineDocumentSpent {
    return inlineDocumentSpent(this.inlineDocument)
  }

  /** Internal extension point: spends again what reused inline tokens spent. */
  protected respendInlineDocument(spent: InlineDocumentSpent): void {
    respendInlineDocument(this.inlineDocument, spent)
  }

  /** Internal extension point for bounded, per-parser inline reuse experiments. */
  protected tokenizeInline(text: string, references: ReadonlyMap<string, LinkReference>, budget?: TokenBudget): InlineToken[] {
    return this.inlineTokenizer.tokenize(text, references, budget)
  }

  private assertNoRawHtmlBlocks(tokens: BlockToken[]): void {
    for (const token of tokens) {
      if (token.type === 'html') throw new TypeError(RAW_HTML_ERROR)

      if (token.type === 'paragraph' || token.type === 'heading') {
        this.assertNoRawHtmlInline(token.tokens)
      } else if (token.type === 'blockquote') {
        this.assertNoRawHtmlBlocks(token.tokens)
      } else if (token.type === 'list') {
        for (const item of token.items) this.assertNoRawHtmlBlocks(item.tokens)
      } else if (token.type === 'table') {
        for (const cell of token.header) this.assertNoRawHtmlInline(cell.tokens)
        for (const row of token.rows) {
          for (const cell of row) this.assertNoRawHtmlInline(cell.tokens)
        }
      }
    }
  }

  private assertNoRawHtmlInline(tokens: InlineToken[]): void {
    for (const token of tokens) {
      if (token.type === 'html') throw new TypeError(RAW_HTML_ERROR)
      if (
        token.type === 'strong'
        || token.type === 'em'
        || token.type === 'del'
        || token.type === 'link'
      ) {
        this.assertNoRawHtmlInline(token.tokens)
      }
    }
  }

  private validateBlockTokens(
    tokens: BlockToken[],
    depth: number,
    active: Set<object>,
    tokenBudget?: TokenBudget
  ): void {
    if (!Array.isArray(tokens)) throw new TypeError('Block tokens must be an array')
    if (depth > HARD_MAX_RENDER_DEPTH) throw new RangeError('Token render depth exceeds 256')

    for (const token of tokens) {
      consumeTokenBudget(tokenBudget)
      this.enterToken(token, active)
      try {
        switch (token.type) {
          case 'heading':
            if (!Number.isSafeInteger(token.level) || token.level < 1 || token.level > 6) {
              throw new TypeError('Heading level must be an integer from 1 to 6')
            }
            this.validateInlineTokens(token.tokens, depth + 1, active, tokenBudget)
            break
          case 'paragraph':
            this.validateInlineTokens(token.tokens, depth + 1, active, tokenBudget)
            break
          case 'blockquote':
            this.validateBlockTokens(token.tokens, depth + 1, active, tokenBudget)
            break
          case 'list':
            if (typeof token.ordered !== 'boolean' || !Array.isArray(token.items)) {
              throw new TypeError('List tokens require an ordered flag and item array')
            }
            if (
              token.ordered
              && token.start !== undefined
              && !Number.isSafeInteger(token.start)
            ) {
              throw new TypeError('Ordered list start must be a safe integer')
            }
            for (const item of token.items) {
              consumeTokenBudget(tokenBudget)
              this.enterToken(item, active)
              try {
                this.validateBlockTokens(item.tokens, depth + 1, active, tokenBudget)
              } finally {
                active.delete(item)
              }
            }
            break
          case 'table':
            if (!Array.isArray(token.align) || !Array.isArray(token.header) || !Array.isArray(token.rows)) {
              throw new TypeError('Table tokens require alignment, header, and row arrays')
            }
            for (const align of token.align) {
              if (align !== null && align !== 'left' && align !== 'center' && align !== 'right') {
                throw new TypeError('Table alignment must be left, center, right, or null')
              }
            }
            for (const cell of token.header) {
              consumeTokenBudget(tokenBudget)
              this.enterToken(cell, active)
              try {
                this.validateInlineTokens(cell.tokens, depth + 1, active, tokenBudget)
              } finally {
                active.delete(cell)
              }
            }
            for (const row of token.rows) {
              if (!Array.isArray(row)) throw new TypeError('Table rows must be arrays')
              for (const cell of row) {
                consumeTokenBudget(tokenBudget)
                this.enterToken(cell, active)
                try {
                  this.validateInlineTokens(cell.tokens, depth + 1, active, tokenBudget)
                } finally {
                  active.delete(cell)
                }
              }
            }
            break
          case 'code':
          case 'hr':
          case 'html':
          case 'definition':
          case 'directive':
            break
          default:
            throw new TypeError('Unknown block token type')
        }
      } finally {
        active.delete(token)
      }
    }
  }

  private validateInlineTokens(
    tokens: InlineToken[],
    depth: number,
    active: Set<object>,
    tokenBudget?: TokenBudget
  ): void {
    if (!Array.isArray(tokens)) throw new TypeError('Inline tokens must be an array')
    if (depth > HARD_MAX_RENDER_DEPTH) throw new RangeError('Token render depth exceeds 256')

    for (const token of tokens) {
      consumeTokenBudget(tokenBudget)
      this.enterToken(token, active)
      try {
        if (
          token.type === 'strong'
          || token.type === 'em'
          || token.type === 'del'
          || token.type === 'link'
        ) {
          this.validateInlineTokens(token.tokens, depth + 1, active, tokenBudget)
        } else if (
          token.type !== 'text'
          && token.type !== 'code'
          && token.type !== 'image'
          && token.type !== 'br'
          && token.type !== 'html'
        ) {
          throw new TypeError('Unknown inline token type')
        }
      } finally {
        active.delete(token)
      }
    }
  }

  private enterToken(token: unknown, active: Set<object>): void {
    if (typeof token !== 'object' || token === null) {
      throw new TypeError('Tokens must be non-null objects')
    }
    if (active.has(token)) throw new TypeError('Cyclic token graph is not renderable')
    active.add(token)
  }

}

/** Public parser constructor with GFM support available when `gfm: true`. */
export class MarkdownParser extends MarkdownParserBase {
  constructor(
    options: ParserOptions = {},
    blockRules: BlockRule[] = options.blocks ?? []
  ) {
    super(options, blockRules, gfmInlineSupport)
  }
}

/**
 * Create a new parser instance
 *
 * @param options - Parser options
 * @returns Parser instance
 */
export function createParser(options: ParserOptions & { blocks: BlockRule[] }): Parser {
  return new MarkdownParser(options, options.blocks)
}
