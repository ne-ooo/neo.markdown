import type { BlockRule } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import { skipUpTo3Spaces } from '../whitespace.js'

/** Scan an HR line starting at `start` up to `end` (or next '\n'). Returns rawEnd or -1. */
export function scanHorizontalRuleEnd(src: string, start = 0, limit = src.length): number {
  const pos = skipUpTo3Spaces(src, start, limit)
  if (pos < 0) return -1
  const marker = src.charCodeAt(pos)
  if (marker !== 45 && marker !== 95 && marker !== 42) return -1 // - _ *
  let count = 1
  let i = pos + 1
  while (i < limit) {
    const c = src.charCodeAt(i)
    if (c === 10) return count >= 3 ? i + 1 : -1
    if (c === marker) {
      count++
    } else if (c !== 32 && c !== 9) {
      return -1
    }
    i++
  }
  return count >= 3 ? limit : -1
}

/** Horizontal rule (`---`, `***`, or `___`). */
export const hr: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'hr',
  priority: 750,
  starts: (src) => scanHorizontalRuleEnd(src) >= 0,
  tokenize(src) {
    const end = scanHorizontalRuleEnd(src)
    if (end < 0) return null
    const raw = end === src.length ? src : src.slice(0, end)
    return { token: { type: 'hr', raw }, raw }
  },
})
