import { dependOnLine } from '../dependencies.js'
import type { BlockRule } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import { isBlankRange, skipUpTo3Spaces, stripIndent } from '../whitespace.js'
import { nestedDepth, ParagraphState } from '../container-state.js'
import { LineSet } from '../line-set.js'

interface QuoteState {
  kind: 'blockquote'; cursor: number; length: number; lines: string[]; lazy: number[]
  paragraph: ReturnType<ParagraphState['snapshot']>
}

function blockquotePrefixEnd(src: string, start = 0, end = src.length): number {
  const pos = skipUpTo3Spaces(src, start, end)
  return pos >= 0 && src.charCodeAt(pos) === 62 ? pos + 1 : -1 // '>'
}

export const blockquote: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'blockquote',
  priority: 650,
  starts: (src) => blockquotePrefixEnd(src) >= 0,
  tokenize(src, _options, context) {
    if (context && context.depth >= context.maxNestingDepth) return null
    if (blockquotePrefixEnd(src) < 0) return null
    const continuation = context?.continuation
    const previous = continuation?.previous as QuoteState | undefined
    const saved = previous?.kind === 'blockquote' ? previous : undefined
    const state = new ParagraphState(saved?.paragraph)
    const lines: string[] = saved?.lines.slice() ?? []
    let lazy: LineSet | undefined = saved?.lazy.length ? new LineSet(saved.lazy) : undefined
    let length = saved?.length ?? 0
    let cursor = saved?.cursor ?? 0
    if (saved) continuation!.reused(cursor)
    const srcLen = src.length
    while (cursor < srcLen) {
      dependOnLine(src, cursor, context)
      const newline = src.indexOf('\n', cursor)
      const lineEnd = newline < 0 ? srcLen : newline
      const next = newline < 0 ? srcLen : newline + 1
      const prefixEnd = blockquotePrefixEnd(src, cursor, lineEnd)
      let content: string
      if (prefixEnd >= 0) {
        content = stripIndent(src.slice(prefixEnd, lineEnd), 1, prefixEnd - cursor)
        if (context?.isLazyLine?.(cursor)) (lazy ??= new LineSet()).add(length)
        else state.feed(content)
      } else {
        if (!state.open || isBlankRange(src, cursor, lineEnd) || context?.interruptsParagraph(src.slice(cursor), 100)) break
        content = src.slice(cursor, lineEnd)
        ;(lazy ??= new LineSet()).add(length)
      }
      lines.push(content)
      length += content.length + 1
      cursor = next
      if (continuation) {
        const end = cursor, count = lines.length, size = length, paragraph = state.snapshot()
        const lazyRef = lazy
        continuation.retain(() => ({ kind: 'blockquote', cursor: end, length: size,
          lines: lines.slice(0, count), lazy: lazyRef ? lazyRef.below(size) : [], paragraph } satisfies QuoteState))
      }
    }
    const raw = cursor === srcLen ? src : src.slice(0, cursor)
    const content = lines.length === 1 ? lines[0] : lines.join('\n')
    // The lines aren't needed while the content is tokenized, unless a
    // continuation snapshot reads them.
    if (!continuation) lines.length = 0
    const tokens = context ? context.tokenize(content, nestedDepth(context, content), lazy) : []
    return { token: { type: 'blockquote', raw, tokens }, raw }
  },
})
