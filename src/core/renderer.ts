/**
 * HTML renderer for converting tokens to HTML
 */

import type {
  Renderer,
  HeadingToken,
  ParagraphToken,
  CodeToken,
  CodeBlockContext,
  CodeBlockRenderHook,
  HrToken,
  BlockquoteToken,
  ListToken,
  ListItemToken,
  HtmlBlockToken,
  HtmlInlineToken,
  TableToken,
  DirectiveToken,
  TextToken,
  StrongToken,
  EmToken,
  DelToken,
  CodeInlineToken,
  LinkToken,
  ImageToken,
  BrToken,
  InlineToken,
  TableCell,
  BlockToken,
} from './types.js'
import { createCodeBlockContext } from './code-context.js'
import { escape, sanitizeUrl } from '../utils/escape.js'

/**
 * Options controlling default renderer behavior
 */
export interface HtmlRendererOptions {
  /** Optional syntax filter for raw HTML tokens. This is not a sanitizer. */
  filterHtml?: (html: string) => string
  /** Add loading="lazy" to all images (default: true) */
  lazyImages?: boolean
  /** Safe link handling for user-generated content */
  safeLinks?: {
    externalRel?: string
    externalTarget?: string
    baseUrl?: string
  } | boolean
}

function isExternalHttpUrl(url: string): boolean {
  if (/^(?:[\\/]|%5c){2}/i.test(url)) return true
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(url)
  if (!scheme) return false
  const protocol = scheme[1].toLowerCase()
  return protocol === 'http' || protocol === 'https' || protocol === 'ftp'
}

function isRelativeUrl(url: string): boolean {
  return !url.startsWith('#') && !/^(?:[\\/]|%5c){2}/i.test(url) && !/^[a-z][a-z\d+.-]*:/i.test(url)
}

function resolveBaseUrl(baseUrl: string | undefined): URL | null {
  if (!baseUrl) return null
  const safeBase = sanitizeUrl(baseUrl)
  if (!safeBase) return null

  try {
    const directoryBase = safeBase.endsWith('/') ? safeBase : `${safeBase}/`
    const base = new URL(directoryBase)
    return base.protocol === 'http:' || base.protocol === 'https:' ? base : null
  } catch {
    return null
  }
}

function resolveAgainstBase(url: string, baseUrl: URL): string {
  return sanitizeUrl(new URL(url, baseUrl).href) || url
}

/**
 * Default HTML renderer implementation
 */
export class HtmlRenderer implements Renderer {
  private rendererOptions: HtmlRendererOptions
  private baseUrl: URL | null
  private outputLimit = Infinity
  private outputLength = 0
  private codeBlockHooks: readonly CodeBlockRenderHook[] = []
  private documentCodeBlockHook: CodeBlockRenderHook | undefined

  /** @internal Attach a structured-call location scope without changing string rendering. */
  setDocumentCodeBlockHook(hook: CodeBlockRenderHook | undefined): void {
    this.documentCodeBlockHook = hook
  }

  constructor(options: HtmlRendererOptions = {}) {
    this.rendererOptions = options
    this.baseUrl = resolveBaseUrl(
      typeof options.safeLinks === 'object' ? options.safeLinks.baseUrl : undefined
    )
  }
  /**
   * Render heading
   */
  heading(token: HeadingToken): string {
    if (!Number.isSafeInteger(token.level) || token.level < 1 || token.level > 6) {
      throw new TypeError('Heading level must be an integer from 1 to 6')
    }
    const text = this.renderInline(token.tokens)
    return `<h${token.level}>${text}</h${token.level}>\n`
  }

  /**
   * Render paragraph
   */
  paragraph(token: ParagraphToken): string {
    const text = this.renderInline(token.tokens)
    return `<p>${text}</p>\n`
  }

  /**
   * Render code block
   */
  code(token: CodeToken, _context?: CodeBlockContext): string {
    const code = escape(token.text)
    const lang = token.lang ? ` class="language-${escape(token.lang)}"` : ''
    return `<pre><code${lang}>${code}</code></pre>\n`
  }

  /** Configure wrappers around the final code renderer, including plugin overrides. */
  setCodeBlockHooks(hooks: readonly CodeBlockRenderHook[]): void {
    this.codeBlockHooks = [...hooks]
  }

  private renderCodeBlock(token: CodeToken): string {
    const documentHook = this.documentCodeBlockHook
    if (!documentHook && !this.codeBlockHooks.length && this.code === HtmlRenderer.prototype.code) return this.code(token)
    const context = createCodeBlockContext(token)
    let render = () => this.code(token, context)
    for (let index = this.codeBlockHooks.length - 1; index >= 0; index--) {
      const hook = this.codeBlockHooks[index]
      const inner = render
      let rendered: string | undefined
      const next = () => rendered ??= inner()
      render = () => {
        const result = hook(context, next)
        if (typeof result !== 'string') throw new TypeError('Code-block hooks must return HTML synchronously')
        return result
      }
    }
    return documentHook ? documentHook(context, render) : render()
  }

  /**
   * Render horizontal rule
   */
  hr(_token: HrToken): string {
    return '<hr>\n'
  }

  /**
   * Render blockquote
   */
  blockquote(token: BlockquoteToken): string {
    const body = this.renderBlock(token.tokens)
    return `<blockquote>\n${body}</blockquote>\n`
  }

  /**
   * Render list
   */
  list(token: ListToken): string {
    const tag = token.ordered ? 'ol' : 'ul'
    if (
      token.ordered
      && token.start !== undefined
      && !Number.isSafeInteger(token.start)
    ) {
      throw new TypeError('Ordered list start must be a safe integer')
    }
    const start = token.ordered && token.start !== undefined && token.start !== 1
      ? ` start="${token.start}"`
      : ''
    const items = token.items
    const itemCount = items.length
    if (this.outputLimit === Infinity) {
      let body = ''
      for (let i = 0; i < itemCount; i++) {
        body += this.listitem(items[i])
      }
      return `<${tag}${start}>\n${body}</${tag}>\n`
    }
    // Each item is counted as it finishes, so a long list stops at the item
    // that passes the limit.
    const bodyAt = this.outputLength + `<${tag}${start}>\n`.length
    this.reach(bodyAt)
    let body = ''
    for (let i = 0; i < itemCount; i++) {
      body += this.listitem(items[i])
      this.reach(bodyAt + body.length)
    }
    return `<${tag}${start}>\n${body}</${tag}>\n`
  }

  /**
   * Render list item
   * Phase 4: Added support for task list checkboxes (GFM extension)
   */
  listitem(token: ListItemToken): string {
    // Phase 4: Render task list checkbox if present
    const checkbox = token.task
      ? `<input type="checkbox"${token.checked ? ' checked' : ''} disabled> `
      : ''

    // Phase 2: Render nested blocks in list items
    const children = token.tokens
    if (children && children.length > 0) {
      // Check if this is a tight list item (no blank lines)
      const isTight = !token.loose

      // For tight lists with single paragraph, unwrap <p> tags
      if (
        isTight &&
        children.length === 1 &&
        children[0].type === 'paragraph'
      ) {
        const text = this.renderInline(children[0].tokens)
        return `<li>${checkbox}${text}</li>\n`
      }
      // Loose list item or multiple blocks: keep <p> tags
      let hasDefinition = false
      for (let i = 0; i < children.length; i++) {
        if (children[i].type === 'definition') {
          hasDefinition = true
          break
        }
      }
      const visible = hasDefinition
        ? children.filter(child => child.type !== 'definition')
        : children
      const visibleLen = visible.length
      const leading = visibleLen > 0 && !(isTight && visible[0].type === 'paragraph') ? '\n' : ''
      if (this.outputLimit === Infinity) {
        let content = ''
        for (let index = 0; index < visibleLen; index++) {
          const child = visible[index]
          if (isTight && child.type === 'paragraph') {
            content += this.renderInline(child.tokens)
            if (index < visibleLen - 1) content += '\n'
          } else {
            content += this.renderBlockToken(child)
          }
        }
        return `<li>${checkbox}${leading}${content}</li>\n`
      }
      // Each child is counted as it finishes, as `renderBlock` does.
      const contentAt = this.outputLength + `<li>${checkbox}${leading}`.length
      this.reach(contentAt)
      let content = ''
      for (let index = 0; index < visibleLen; index++) {
        const child = visible[index]
        if (isTight && child.type === 'paragraph') {
          content += this.renderInline(child.tokens)
          if (index < visibleLen - 1) content += '\n'
        } else content += this.renderBlockToken(child)
        this.reach(contentAt + content.length)
      }
      return `<li>${checkbox}${leading}${content}</li>\n`
    }
    // Fallback: render text only
    const text = escape(token.text)
    return `<li>${checkbox}${text}</li>\n`
  }

  /**
   * Render HTML (if allowed)
   */
  html(token: HtmlBlockToken | HtmlInlineToken): string {
    return this.rendererOptions.filterHtml?.(token.text) ?? token.text
  }

  /**
   * Render table
   */
  table(token: TableToken): string {
    // A short row is padded to the header's width, so a table of one-character
    // rows can render to many times its length: each cell and row is counted
    // as it finishes. The count leaves out `<tbody>` and a row's own markup
    // until the row finishes, since an override decides them.
    const headerAt = this.outputLength + '<table>\n<thead>\n'.length
    this.reach(headerAt)
    const header = this.renderTableRow(token.header, token.align, true, headerAt)
    const bodyAt = headerAt + header.length + '</thead>\n'.length
    let body = ''
    for (const row of token.rows) {
      body += this.renderTableRow(row, token.align, false, bodyAt + body.length)
      this.reach(bodyAt + body.length)
    }

    return `<table>\n<thead>\n${header}</thead>\n${body ? `<tbody>\n${body}</tbody>\n` : ''}</table>\n`
  }

  private renderTableRow(
    row: TableCell[],
    align: TableToken['align'],
    header: boolean,
    rowAt: number,
  ): string {
    const len = row.length
    if (this.outputLimit === Infinity && this.tablerow === HtmlRenderer.prototype.tablerow) {
      let cellsHtml = ''
      for (let i = 0; i < len; i++) {
        cellsHtml += this.tablecell(this.renderInline(row[i].tokens), align[i], header)
      }
      return `<tr>\n${cellsHtml}</tr>\n`
    }
    const cells: string[] = []
    let length = 0
    this.reach(rowAt)
    for (let i = 0; i < len; i++) {
      const html = this.tablecell(this.renderInline(row[i].tokens), align[i], header)
      cells.push(html)
      length += html.length
      this.reach(rowAt + length)
    }
    return this.tablerow(cells)
  }

  /**
   * Render table row
   */
  tablerow(cells: string[]): string {
    return `<tr>\n${cells.join('')}</tr>\n`
  }

  /**
   * Render table cell
   */
  tablecell(text: string, align: 'left' | 'center' | 'right' | null, header: boolean): string {
    if (align !== null && align !== 'left' && align !== 'center' && align !== 'right') {
      throw new TypeError('Table alignment must be left, center, right, or null')
    }
    const tag = header ? 'th' : 'td'
    const alignAttr = align ? ` align="${align}"` : ''
    return `<${tag}${alignAttr}>${text}</${tag}>\n`
  }

  /**
   * Render directive (default: no-op, plugins override this)
   */
  directive(_token: DirectiveToken): string {
    return ''
  }

  /**
   * Apply renderer method overrides from plugins
   */
  applyOverrides(overrides: Map<keyof Renderer, Renderer[keyof Renderer]>): void {
    for (const [method, fn] of overrides) {
      ;(this as Record<string, unknown>)[method] = fn
    }
  }

  /**
   * Render text
   */
  text(token: TextToken): string {
    return escape(token.text)
  }

  /**
   * Render strong (bold)
   */
  strong(token: StrongToken): string {
    const text = this.renderInline(token.tokens)
    return `<strong>${text}</strong>`
  }

  /**
   * Render emphasis (italic)
   */
  em(token: EmToken): string {
    const text = this.renderInline(token.tokens)
    return `<em>${text}</em>`
  }

  /**
   * Render strikethrough (del)
   * Phase 4: GFM extension
   */
  del(token: DelToken): string {
    const text = this.renderInline(token.tokens)
    return `<del>${text}</del>`
  }

  /**
   * Render inline code
   */
  codespan(token: CodeInlineToken): string {
    return `<code>${escape(token.text)}</code>`
  }

  /**
   * Render link
   */
  link(token: LinkToken): string {
    let href = sanitizeUrl(token.href)
    if (!href && token.href !== '') {
      // Dangerous URL, render as text
      return this.renderInline(token.tokens)
    }

    const safeLinks = this.rendererOptions.safeLinks
    let extraAttrs = ''

    if (safeLinks) {
      const config = typeof safeLinks === 'object' ? safeLinks : {}
      const isAnchor = href.startsWith('#')

      if (!isAnchor && this.baseUrl && isRelativeUrl(href)) {
        href = resolveAgainstBase(href, this.baseUrl)
      }

      if (isExternalHttpUrl(href)) {
        const rel = config.externalRel ?? 'nofollow noopener noreferrer'
        const target = config.externalTarget ?? '_blank'
        extraAttrs = ` rel="${escape(rel)}" target="${escape(target)}"`
      }
    }

    const title = token.title ? ` title="${escape(token.title)}"` : ''
    const text = this.renderInline(token.tokens)
    return `<a href="${escape(href)}"${title}${extraAttrs}>${text}</a>`
  }

  /**
   * Render image
   */
  image(token: ImageToken): string {
    let src = sanitizeUrl(token.href)
    if (!src && token.href !== '') {
      // Dangerous URL, render as text
      return escape(token.text)
    }

    // Resolve relative image URLs against baseUrl
    const safeLinks = this.rendererOptions.safeLinks
    if (
      safeLinks
      && this.baseUrl
      && isRelativeUrl(src)
    ) {
      src = resolveAgainstBase(src, this.baseUrl)
    }

    const title = token.title ? ` title="${escape(token.title)}"` : ''
    const alt = escape(token.text)
    const loading = this.rendererOptions.lazyImages !== false ? ' loading="lazy"' : ''
    return `<img src="${escape(src)}" alt="${alt}"${title}${loading}>`
  }

  /**
   * Render line break
   */
  br(_token: BrToken): string {
    return '<br>\n'
  }

  /**
   * Render block tokens to HTML
   */
  renderBlock(tokens: BlockToken[]): string {
    const len = tokens.length
    let html = ''
    if (this.outputLimit === Infinity) {
      for (let i = 0; i < len; i++) {
        html += this.renderBlockToken(tokens[i])
      }
      return html
    }
    for (let i = 0; i < len; i++) {
      const start = this.outputLength
      html += this.counted(start, this.renderBlockToken(tokens[i]))
    }
    return html
  }

  /**
   * @internal Render `render` with at most `limit` code units of output.
   * `outputLength` tracks the document rendered so far: a token's HTML holds
   * its children's, so when a token finishes, the length becomes where it
   * started plus its own length, and its children are counted once. Each
   * child, list item, and table cell checks the limit as it finishes, so an
   * expanding token stops before its HTML is built. The count may trail the
   * output by a tag's length while a token renders, and never runs ahead of
   * HTML that a renderer keeps.
   */
  withOutputLimit<T>(limit: number, render: () => T): T {
    const previousLimit = this.outputLimit
    const previousLength = this.outputLength
    this.outputLimit = limit
    this.outputLength = 0
    try {
      return render()
    } finally {
      this.outputLimit = previousLimit
      this.outputLength = previousLength
    }
  }

  private counted(start: number, html: string): string {
    this.reach(start + html.length)
    return html
  }

  /** Record that the document rendered so far is `length` long. */
  private reach(length: number): void {
    if (this.outputLimit === Infinity) return
    this.outputLength = length
    if (length > this.outputLimit) {
      throw new RangeError(`Rendered HTML exceeds maxOutputLength ${this.outputLimit}`)
    }
  }

  /**
   * Render single block token
   */
  private renderBlockToken(token: BlockToken): string {
    switch (token.type) {
      case 'heading':
        return this.heading(token)
      case 'paragraph':
        return this.paragraph(token)
      case 'code':
        return this.renderCodeBlock(token)
      case 'hr':
        return this.hr(token)
      case 'blockquote':
        return this.blockquote(token)
      case 'list':
        return this.list(token)
      case 'html':
        return this.html(token)
      case 'table':
        return this.table(token)
      case 'definition':
        return ''
      case 'directive':
        return this.directive(token)
      default:
        return ''
    }
  }

  /**
   * Render inline tokens to HTML
   */
  renderInline(tokens: InlineToken[]): string {
    const len = tokens.length
    if (len === 0) return ''
    if (this.outputLimit === Infinity) {
      if (len === 1) return this.renderInlineToken(tokens[0])
      let html = ''
      for (let i = 0; i < len; i++) {
        html += this.renderInlineToken(tokens[i])
      }
      return html
    }
    let html = ''
    for (let i = 0; i < len; i++) {
      const start = this.outputLength
      html += this.counted(start, this.renderInlineToken(tokens[i]))
    }
    return html
  }

  /**
   * Render single inline token
   */
  private renderInlineToken(token: InlineToken): string {
    switch (token.type) {
      case 'text':
        return this.text(token)
      case 'strong':
        return this.strong(token)
      case 'em':
        return this.em(token)
      case 'del':
        return this.del(token)
      case 'code':
        return this.codespan(token)
      case 'link':
        return this.link(token)
      case 'image':
        return this.image(token)
      case 'br':
        return this.br(token)
      case 'html':
        return this.html(token)
      default:
        return ''
    }
  }
}
