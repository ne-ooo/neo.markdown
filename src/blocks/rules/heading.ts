import type { BlockRule } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import { skipUpTo3Spaces } from '../whitespace.js'

function parseAtxPrefix(src: string): { level: 1 | 2 | 3 | 4 | 5 | 6; textStart: number; lineEnd: number } | null {
  const pos = skipUpTo3Spaces(src)
  if (pos < 0 || src.charCodeAt(pos) !== 35) return null // '#'
  const len = src.length
  let end = pos + 1
  while (end < len && end - pos < 7 && src.charCodeAt(end) === 35) end++
  const level = end - pos
  if (level > 6) return null
  if (end < len) {
    const after = src.charCodeAt(end)
    if (after !== 32 && after !== 9 && after !== 10) return null
  }
  const newline = src.indexOf('\n', end)
  const lineEnd = newline === -1 ? len : newline
  // Match JS RegExp `.` semantics: U+2028 (LS) and U+2029 (PS) do not match `.`.
  for (let i = end; i < lineEnd; i++) {
    const c = src.charCodeAt(i)
    if (c === 0x2028 || c === 0x2029) return null
  }
  return { level: level as 1 | 2 | 3 | 4 | 5 | 6, textStart: end, lineEnd }
}

/** ATX heading rule (`# Heading`). */
export const heading: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'heading',
  priority: 800,
  starts: (src) => parseAtxPrefix(src) !== null,
  tokenize(src) {
    const prefix = parseAtxPrefix(src)
    if (!prefix) return null
    const len = src.length
    const lineEnd = prefix.lineEnd
    let rawEnd = lineEnd
    while (rawEnd < len && src.charCodeAt(rawEnd) === 10) rawEnd++
    const raw = rawEnd === len ? src : src.slice(0, rawEnd)
    const text = headingText(src.slice(prefix.textStart, lineEnd))
    return { token: { type: 'heading', raw, level: prefix.level, text, tokens: [] }, raw }
  },
})

const isSpaceOrTab = (char: string | undefined): boolean => char === ' ' || char === '\t'

/**
 * The heading's text without its optional closing sequence (`##` preceded by
 * spaces or tabs, or the whole text) and without outer spaces and tabs.
 * Scanned from the end: trailing-run patterns retried the run at every offset,
 * so a long run of spaces before a final character took quadratic time.
 */
export function headingText(value: string): string {
  let end = value.length
  while (end > 0 && isSpaceOrTab(value[end - 1])) end--
  let hashes = end
  while (hashes > 0 && value[hashes - 1] === '#') hashes--
  if (hashes < end) {
    let gap = hashes
    while (gap > 0 && isSpaceOrTab(value[gap - 1])) gap--
    if (gap === 0 || gap < hashes) value = value.slice(0, gap)
  }
  let start = 0
  let finish = value.length
  while (start < finish && isSpaceOrTab(value[start])) start++
  while (finish > start && isSpaceOrTab(value[finish - 1])) finish--
  return value.slice(start, finish)
}
