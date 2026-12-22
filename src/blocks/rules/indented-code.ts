import { dependOnLine } from '../dependencies.js'
import type { BlockRule } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import { indentation, isBlankRange, stripIndent } from '../whitespace.js'

export const indentedCode: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'indentedCode',
  priority: 500,
  // Indented code cannot interrupt an open paragraph.
  starts: () => false,
  tokenize(src, _options, context) {
    const c0 = src.charCodeAt(0)
    if (c0 !== 32 && c0 !== 9) return null
    const firstEnd = src.indexOf('\n')
    const firstLimit = firstEnd < 0 ? src.length : firstEnd
    if (indentation(src) < 4) return null
    // Match `String.prototype.trim()` semantics (including Unicode whitespace such as U+00A0).
    let hasVisibleAscii = false
    let needsTrimCheck = false
    for (let i = 0; i < firstLimit; i++) {
      const c = src.charCodeAt(i)
      if (c > 32 && c < 127) {
        hasVisibleAscii = true
        break
      }
      if (c !== 32 && c !== 9) {
        needsTrimCheck = true
      }
    }
    if (!hasVisibleAscii && (!needsTrimCheck || !src.slice(0, firstLimit).trim())) return null
    const lines: string[] = []
    let cursor = 0
    let end = 0
    let contentLines = 0
    while (cursor < src.length) {
      dependOnLine(src, cursor, context)
      const newline = src.indexOf('\n', cursor)
      const lineEnd = newline < 0 ? src.length : newline
      const next = newline < 0 ? src.length : newline + 1
      const blank = isBlankRange(src, cursor, lineEnd)
      const line = src.slice(cursor, lineEnd)
      if (!blank && indentation(line) < 4) break
      lines.push(stripIndent(line, 4))
      if (!blank) { end = next; contentLines = lines.length }
      cursor = next
    }
    if (cursor >= src.length) context?.dependOn?.(src.length + 1)
    const raw = src.slice(0, end)
    return { token: { type: 'code', raw, text: lines.slice(0, contentLines).join('\n') + '\n' }, raw }
  },
})
