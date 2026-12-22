import type { BlockRule } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import { htmlBlockStart } from '../../utils/html-syntax.js'
import { dependOnLine } from '../dependencies.js'
import { isBlankRange, skipUpTo3Spaces } from '../whitespace.js'

function firstLineSlice(src: string): string {
  const nl = src.indexOf('\n')
  return nl < 0 ? src : src.slice(0, nl)
}

export const html: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'html',
  priority: 550,
  starts(src, options) {
    if (options.allowHtml !== true) return false
    const pos = skipUpTo3Spaces(src)
    if (pos < 0 || src.charCodeAt(pos) !== 60) return false // '<'
    return htmlBlockStart(firstLineSlice(src))?.interrupts === true
  },
  tokenize(src, options, context) {
    if (!options.allowHtml) return null
    const pos = skipUpTo3Spaces(src)
    if (pos < 0 || src.charCodeAt(pos) !== 60) return null // '<'
    const start = htmlBlockStart(firstLineSlice(src))
    if (!start) return null
    let cursor = 0
    while (cursor < src.length) {
      dependOnLine(src, cursor, context)
      const lineStart = cursor
      const newline = src.indexOf('\n', cursor)
      const lineEnd = newline < 0 ? src.length : newline
      const next = newline < 0 ? src.length : newline + 1
      if (!start.close && isBlankRange(src, lineStart, lineEnd)) break
      cursor = next
      if (start.close && start.close.test(src.slice(lineStart, lineEnd))) break
    }
    const raw = src.slice(0, cursor)
    return { token: { type: 'html', raw, text: raw }, raw }
  },
})
