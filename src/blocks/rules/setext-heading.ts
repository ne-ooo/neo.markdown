import { dependOnLine } from '../dependencies.js'
import type { BlockRule } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import {
  indentation,
  isBlankRange,
  skipUpTo3Spaces,
  trimLeadingSpacesTabs,
  trimTrailingSpacesTabsNewlines,
} from '../whitespace.js'
import { listMarker, mayStartListMarker } from '../container-state.js'

function setextUnderlineLevel(src: string, start: number, end: number): 1 | 2 | 0 {
  const pos = skipUpTo3Spaces(src, start, end)
  if (pos < 0) return 0
  const marker = src.charCodeAt(pos)
  if (marker !== 61 && marker !== 45) return 0 // = or -
  let i = pos + 1
  while (i < end && src.charCodeAt(i) === marker) i++
  while (i < end) {
    const c = src.charCodeAt(i)
    if (c !== 32 && c !== 9) return 0
    i++
  }
  return marker === 61 ? 1 : 2
}

export const setextHeading: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'setextHeading',
  // Plugins positioned immediately before paragraphs get the first chance.
  priority: 100.5,
  starts: () => false,
  tokenize(src, _options, context) {
    const srcLen = src.length
    const firstNewline = src.indexOf('\n')
    // A setext heading requires at least a content line and a following underline line.
    if (firstNewline < 0 || firstNewline + 1 >= srcLen) return null
    // Fast reject when the second line is blank (most paragraphs end at a blank line).
    const secondNewline = src.indexOf('\n', firstNewline + 1)
    const secondEnd = secondNewline < 0 ? srcLen : secondNewline
    if (isBlankRange(src, firstNewline + 1, secondEnd)) return null
    if (isBlankRange(src, 0, firstNewline)) return null

    // When not tracking incremental dependencies, scan for a setext underline
    // before running the line-0 interruption checks (which almost always return
    // null because 99%+ of multi-line paragraphs have no setext underline).
    if (!context?.dependOn) {
      let scan = firstNewline + 1
      let foundUnderline = false
      while (scan < srcLen) {
        const nl = src.indexOf('\n', scan)
        const lineEnd = nl < 0 ? srcLen : nl
        if (setextUnderlineLevel(src, scan, lineEnd) !== 0 && !context?.isLazyLine?.(scan)) {
          foundUnderline = true
          break
        }
        if (isBlankRange(src, scan, lineEnd) || context?.interruptsParagraph(src.slice(scan), 100)) {
          return null
        }
        if (nl < 0) return null
        scan = nl + 1
      }
      if (!foundUnderline) return null
    }

    if (
      indentation(src) >= 4
      || (mayStartListMarker(src, 0, firstNewline) && listMarker(src.slice(0, firstNewline)))
      || context?.interruptsParagraph(src, 100)
    ) {
      return null
    }

    const lines: string[] = [src.slice(0, firstNewline)]
    let cursor = firstNewline + 1
    while (cursor < srcLen) {
      dependOnLine(src, cursor, context)
      const newline = src.indexOf('\n', cursor)
      const lineEnd = newline < 0 ? srcLen : newline
      const next = newline < 0 ? srcLen : newline + 1
      const level = setextUnderlineLevel(src, cursor, lineEnd)
      if (level !== 0 && !context?.isLazyLine?.(cursor)) {
        const raw = next === srcLen ? src : src.slice(0, next)
        let text: string
        if (lines.length === 1) {
          text = trimTrailingSpacesTabsNewlines(trimLeadingSpacesTabs(lines[0]))
        } else {
          for (let i = 0; i < lines.length; i++) lines[i] = trimLeadingSpacesTabs(lines[i])
          text = trimTrailingSpacesTabsNewlines(lines.join('\n'))
        }
        return { token: { type: 'heading', raw, level, text, tokens: [] }, raw }
      }
      if (isBlankRange(src, cursor, lineEnd) || context?.interruptsParagraph(src.slice(cursor), 100)) break
      lines.push(src.slice(cursor, lineEnd))
      cursor = next
    }
    return null
  },
})
