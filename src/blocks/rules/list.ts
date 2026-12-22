import { dependOnLine } from '../dependencies.js'
import type { BlockRule, ListItemToken } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import { indentationAt, isBlankRange, skipUpTo3Spaces, stripIndent } from '../whitespace.js'
import { listMarker, mayStartListMarker, nestedDepth, ParagraphState } from '../container-state.js'
import { LineSet } from '../line-set.js'

interface ListState {
  kind: 'list'; cursor: number; items: ListItemToken[]; loose: boolean; previousBlank: boolean; cost: number
  /** Nested work the saved items spent, and whether any was flattened. */
  nestedCost: number; nestedRefused: boolean
  current: {
    start: number; marker: NonNullable<ReturnType<typeof listMarker>>; content: string
    task: string | undefined; lines: string[]; lazy: number[]; contentLength: number; blank: boolean
    paragraph: ReturnType<ParagraphState['snapshot']>
  }
}

function isStarOrDashHr(src: string, start: number, end: number): boolean {
  const pos = skipUpTo3Spaces(src, start, end)
  if (pos < 0) return false
  const marker = src.charCodeAt(pos)
  if (marker !== 42 && marker !== 45) return false // * or -
  let count = 1
  for (let i = pos + 1; i < end; i++) {
    const c = src.charCodeAt(i)
    if (c === marker) count++
    else if (c !== 32 && c !== 9) return false
  }
  return count >= 3
}

function hasBlankLineAt(src: string, cursor: number): number {
  const nl = src.indexOf('\n', cursor)
  if (nl < 0) return -1
  return isBlankRange(src, cursor, nl) ? nl + 1 : -1
}

export const list: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'list',
  priority: 600,
  starts(src) {
    if (!mayStartListMarker(src)) return false
    const nl = src.indexOf('\n')
    const marker = listMarker(nl < 0 ? src : src.slice(0, nl))
    return Boolean(marker && !isBlankRange(marker.text, 0, marker.text.length) && (!marker.ordered || parseInt(marker.marker, 10) === 1))
  },
  tokenize(src, options, context) {
    if (context && context.depth >= context.maxNestingDepth) return null
    if (!mayStartListMarker(src)) return null
    const srcLen = src.length
    const firstNl = src.indexOf('\n')
    const firstLineEnd = firstNl < 0 ? srcLen : firstNl
    const first = listMarker(firstNl < 0 ? src : src.slice(0, firstNl))
    if (!first) return null
    const firstMarkerEndChar = first.marker.charCodeAt(first.marker.length - 1)
    const continuation = context?.continuation
    const previous = continuation?.previous as ListState | undefined
    const initialNested = continuation?.nested?.()
    // Saved items render as a fresh parse would only with their whole nested
    // cost still left; otherwise the list is scanned again.
    const saved = previous?.kind === 'list' && !previous.nestedRefused
      && previous.nestedCost <= (initialNested?.remaining ?? Infinity) ? previous : undefined
    const initialBudget = continuation?.budget() ?? 0
    const items: ListItemToken[] = saved?.items.slice() ?? []
    let cursor = saved?.cursor ?? 0
    let loose = saved?.loose ?? false
    let previousBlank = saved?.previousBlank ?? false
    let pending = saved?.current
    if (saved) {
      context!.consumeTokens(saved.cost)
      context!.reserveNested?.(saved.nestedCost)
      continuation!.reused(cursor)
    }
    const gfm = options.gfm === true
    let nextMarker: ReturnType<typeof listMarker> | undefined = !saved && !pending ? first : undefined
    let nextMarkerNl = firstNl
    let nextMarkerLineEnd = firstLineEnd
    while (cursor < srcLen || pending) {
      const resumed = pending
      pending = undefined
      let marker: NonNullable<ReturnType<typeof listMarker>>
      let itemStart: number
      let content: string
      let task: string | undefined
      let lines: string[] | undefined
      let lineCount: number
      let lazy: LineSet | undefined
      let state: ParagraphState | undefined
      let contentLength: number
      let blank: boolean
      if (resumed) {
        marker = resumed.marker; itemStart = resumed.start; content = resumed.content; task = resumed.task
        lines = resumed.lines.slice(); lineCount = lines.length
        lazy = resumed.lazy.length ? new LineSet(resumed.lazy) : undefined
        state = new ParagraphState(resumed.paragraph)
        contentLength = resumed.contentLength; blank = resumed.blank
      } else {
        dependOnLine(src, cursor, context)
        let newline: number
        let lineEnd: number
        let found: ReturnType<typeof listMarker>
        if (nextMarker) {
          found = nextMarker
          nextMarker = undefined
          newline = nextMarkerNl
          lineEnd = nextMarkerLineEnd
          if (found.marker.charCodeAt(found.marker.length - 1) !== firstMarkerEndChar) break
        } else {
          newline = src.indexOf('\n', cursor)
          lineEnd = newline < 0 ? srcLen : newline
          if (!mayStartListMarker(src, cursor, lineEnd)) break
          found = listMarker(src.slice(cursor, lineEnd))
          if (!found || found.marker.charCodeAt(found.marker.length - 1) !== firstMarkerEndChar) break
        }
        if (isStarOrDashHr(src, cursor, lineEnd)) break
        marker = found; itemStart = cursor
        if (items.length && previousBlank) loose = true
        content = isBlankRange(marker.text, 0, marker.text.length) ? '' : marker.text
        task = undefined
        if (gfm && content.length >= 4 && content.charCodeAt(0) === 91 && content.charCodeAt(2) === 93) { // [ ]
          const flag = content.charCodeAt(1)
          const sp = content.charCodeAt(3)
          if ((flag === 32 || flag === 120 || flag === 88) && (sp === 32 || sp === 9)) {
            task = content[1]
            let trimStart = 4
            while (trimStart < content.length && (content.charCodeAt(trimStart) === 32 || content.charCodeAt(trimStart) === 9)) trimStart++
            content = content.slice(trimStart)
          }
        }
        lines = continuation ? [content] : undefined
        lineCount = 1
        lazy = undefined
        if (continuation) {
          state = new ParagraphState()
          state.feed(content)
        }
        contentLength = content.length + 1
        cursor = newline < 0 ? srcLen : newline + 1
        blank = false
      }
      const retain = continuation ? () => {
        const end = cursor, count = lines!.length, size = contentLength, itemCount = items.length
        const prefixLoose = loose, prefixBlank = previousBlank, tailBlank = blank, paragraph = state!.snapshot()
        const cost = initialBudget - continuation.budget()
        const nested = continuation.nested?.()
        const nestedCost = initialNested && nested ? initialNested.remaining - nested.remaining : 0
        const nestedRefused = Boolean(initialNested && nested && nested.refusals !== initialNested.refusals)
        const lazyRef = lazy
        continuation.retain(() => ({ kind: 'list', cursor: end, items: items.slice(0, itemCount),
          loose: prefixLoose, previousBlank: prefixBlank, cost, nestedCost, nestedRefused, current: {
            start: itemStart, marker, content, task, lines: lines!.slice(0, count),
            lazy: lazyRef ? lazyRef.below(size) : [], contentLength: size, blank: tailBlank, paragraph,
          } } satisfies ListState))
      } : undefined
      retain?.()
      while (cursor < srcLen) {
        dependOnLine(src, cursor, context)
        const newline = src.indexOf('\n', cursor)
        const lineEnd = newline < 0 ? srcLen : newline
        const next = newline < 0 ? srcLen : newline + 1
        if (isBlankRange(src, cursor, lineEnd)) {
          if (lineCount === 1 && content.length === 0) break
          if (!lines) lines = [content]
          lines.push(''); lineCount++; contentLength++; blank = true
          if (state) state.feed('')
          cursor = next; retain?.(); continue
        }
        const indent = indentationAt(src, cursor, lineEnd)
        let body: string
        if (indent >= marker.contentIndent) {
          const line = src.slice(cursor, lineEnd)
          body = stripIndent(line, marker.contentIndent)
          if (context?.isLazyLine?.(cursor)) {
            if (!state) {
              state = new ParagraphState()
              if (lines) {
                for (let k = 0; k < lines.length; k++) state.feed(lines[k])
              } else {
                state.feed(content)
              }
            }
            ;(lazy ??= new LineSet()).add(contentLength)
          } else if (state) {
            state.feed(body)
          }
        } else {
          if (blank) break
          if (mayStartListMarker(src, cursor, lineEnd)) {
            const candidate = listMarker(src.slice(cursor, lineEnd))
            if (candidate) {
              nextMarker = candidate
              nextMarkerNl = newline
              nextMarkerLineEnd = lineEnd
              break
            }
          }
          if (!state) {
            state = new ParagraphState()
            if (lines) {
              for (let k = 0; k < lines.length; k++) state.feed(lines[k])
            } else {
              state.feed(content)
            }
          }
          if (!state.open || context?.interruptsParagraph(src.slice(cursor), 100)) break
          body = src.slice(cursor, lineEnd)
          ;(lazy ??= new LineSet()).add(contentLength)
        }
        if (!lines) lines = [content]
        lines.push(body); lineCount++; contentLength += body.length + 1
        blank = false; cursor = next; retain?.()
      }
      previousBlank = blank || (lineCount === 1 && content.length === 0 && hasBlankLineAt(src, cursor) >= 0)
      const text = (lines && lines.length > 1 ? lines.join('\n') : content) + '\n'
      if (!continuation && lines) lines.length = 0
      const tokens = context ? context.tokenize(text, nestedDepth(context, text), lazy, itemStart) : []
      // Blank lines inside a child block do not make its containing list loose.
      if (tokens.length > 1) {
        let offset = 0
        for (let index = 0; index < tokens.length; index++) {
          const token = tokens[index]
          const start = text.indexOf(token.raw, offset)
          if (index > 0 && start >= 0 && (
            /\n[ \t]*\n/.test(text.slice(Math.max(0, offset - 1), start))
            || (tokens[index - 1].type !== 'code' && /\n[ \t]*\n$/.test(tokens[index - 1].raw))
          )) loose = true
          offset = Math.max(offset, start + token.raw.length)
        }
      }
      context?.consumeTokens()
      items.push({ text: content, loose: false, ...(task ? { task: true, checked: task.toLowerCase() === 'x' } : {}), tokens })
      if (previousBlank) {
        let nextBlank = hasBlankLineAt(src, cursor)
        while (nextBlank >= 0) {
          cursor = nextBlank
          nextMarker = undefined
          nextBlank = hasBlankLineAt(src, cursor)
        }
      }
    }
    if (!items.length) return null
    const raw = cursor === srcLen ? src : src.slice(0, cursor)
    return { token: { type: 'list', raw, ordered: first.ordered,
      start: first.ordered ? parseInt(first.marker, 10) : undefined,
      items: loose ? items.map(item => ({ ...item, loose: true })) : items }, raw }
  },
})
