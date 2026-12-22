import { dependOnLine } from '../dependencies.js'
import type { BlockRule } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import {
  isBlankRange,
  trimLeadingSpacesTabs,
  trimTrailingSpacesTabsNewlines,
} from '../whitespace.js'

/** Paragraph fallback rule. */
export const paragraph: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'paragraph',
  priority: 100,
  starts: (src) => Boolean(src.length > 0 && src.charCodeAt(0) !== 10),
  tokenize(src, _options, context) {
    const srcLen = src.length
    const firstNewline = src.indexOf('\n')
    const firstEnd = firstNewline === -1 ? srcLen : firstNewline
    if (isBlankRange(src, 0, firstEnd)) return null

    let cursor = firstNewline === -1 ? srcLen : firstNewline + 1
    let rawEnd = firstEnd
    let lines: string[] | undefined

    while (cursor < srcLen) {
      dependOnLine(src, cursor, context)
      const newline = src.indexOf('\n', cursor)
      const lineEnd = newline === -1 ? srcLen : newline
      if (isBlankRange(src, cursor, lineEnd) || context?.interruptsParagraph(src.slice(cursor), 100)) break
      if (!lines) {
        lines = [trimLeadingSpacesTabs(src.slice(0, firstEnd))]
      }
      lines.push(trimLeadingSpacesTabs(src.slice(cursor, lineEnd)))
      rawEnd = lineEnd
      if (newline === -1) {
        cursor = srcLen
        break
      }
      cursor = newline + 1
    }

    const raw = rawEnd === srcLen ? src : src.slice(0, rawEnd)
    const text = lines
      ? trimTrailingSpacesTabsNewlines(lines.join('\n'))
      : trimTrailingSpacesTabsNewlines(trimLeadingSpacesTabs(raw))
    if (!text) return null
    return { token: { type: 'paragraph', raw, text, tokens: [] }, raw }
  },
})
