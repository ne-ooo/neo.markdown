import { dependOnLine } from '../dependencies.js'
import type { BlockRule, BlockRuleContext, TableCell } from '../../core/types.js'
import { markBuiltinBlockRule } from '../../core/builtin-rules.js'
import { isBlankRange } from '../whitespace.js'

const TABLE = /^ {0,3}((?=\S)(?=[^\n]*\|)[^\n]+)\n {0,3}((?=[ :|-]*\|)[ :|-]+)(?:\n|$)/
interface TableState {
  kind: 'table'; cursor: number; cost: number; header: TableCell[]
  align: Array<'left' | 'center' | 'right' | null>; rows: TableCell[][]
}

function mayStartTable(src: string): boolean {
  const firstNl = src.indexOf('\n')
  if (firstNl < 1 || firstNl + 1 >= src.length) return false
  // Match TABLE regex line 2 (` {0,3}((?=[ :|-]*\|)[ :|-]+)`), which permits 4+ leading spaces.
  let line2Pos = firstNl + 1
  const len = src.length
  while (line2Pos < len && src.charCodeAt(line2Pos) === 32) line2Pos++
  if (line2Pos >= len) return false
  const c = src.charCodeAt(line2Pos)
  if (c !== 124 && c !== 45 && c !== 58) return false // | - :
  for (let i = 0; i < firstNl; i++) {
    if (src.charCodeAt(i) === 124) return true
  }
  return false
}

function splitRow(line: string): string[] {
  let value = line.trim()
  if (value.startsWith('|')) value = value.slice(1)
  if (value.endsWith('|')) {
    let backslashes = 0
    for (let index = value.length - 2; index >= 0 && value.charCodeAt(index) === 92; index--) {
      backslashes++
    }
    if ((backslashes & 1) === 0) value = value.slice(0, -1)
  }

  const cells: string[] = []
  const len = value.length
  let start = 0
  let cell = ''
  for (let index = 0; index < len; index++) {
    const c = value.charCodeAt(index)
    if (c === 92 && index + 1 < len && value.charCodeAt(index + 1) === 124) { // \|
      if (start < index) cell += value.slice(start, index)
      cell += '|'
      index++
      start = index + 1
    } else if (c === 124) { // |
      cells.push(cell ? cell + value.slice(start, index) : value.slice(start, index))
      cell = ''
      start = index + 1
    }
  }
  cells.push(cell ? cell + value.slice(start) : value.slice(start))
  return cells
}

function parseRow(line: string, context?: BlockRuleContext): TableCell[] {
  const values = splitRow(line)
  context?.consumeTokens(values.length)
  const cells: TableCell[] = []
  for (let i = 0; i < values.length; i++) {
    cells.push({ text: values[i].trim(), tokens: [] })
  }
  return cells
}

const ALIGN_CELL = /^:?-+:?$/

function parseAlignment(line: string): Array<'left' | 'center' | 'right' | null> {
  const raw = splitRow(line)
  if (raw.length === 0) return []
  const result: Array<'left' | 'center' | 'right' | null> = []
  for (let i = 0; i < raw.length; i++) {
    const delimiter = raw[i].trim()
    if (!ALIGN_CELL.test(delimiter)) return []
    const left = delimiter.charCodeAt(0) === 58 // ':'
    const right = delimiter.charCodeAt(delimiter.length - 1) === 58
    result.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null)
  }
  return result
}

/** GFM table rule. */
export const table: BlockRule = /* @__PURE__ */ markBuiltinBlockRule({
  name: 'table',
  priority: 700,
  starts: (src, options) => options.gfm === true && mayStartTable(src) && TABLE.test(src),
  tokenize(src, options, context) {
    if (options.gfm !== true || !mayStartTable(src)) return null
    const match = TABLE.exec(src)
    if (!match) return null

    const continuation = context?.continuation
    const previous = continuation?.previous as TableState | undefined
    const saved = previous?.kind === 'table' ? previous : undefined
    const initialBudget = continuation?.budget() ?? 0
    const align = saved?.align ?? parseAlignment(match[2])
    if (align.length === 0) return null
    const header = saved?.header ?? parseRow(match[1], context)
    if (header.length !== align.length) return null
    if (saved) { context!.consumeTokens(saved.cost); continuation!.reused(saved.cursor) }

    const rows: TableCell[][] = saved?.rows.slice() ?? []
    let cursor = saved?.cursor ?? match[0].length
    const srcLen = src.length
    while (cursor < srcLen) {
      dependOnLine(src, cursor, context)
      const newline = src.indexOf('\n', cursor)
      const end = newline < 0 ? srcLen : newline
      if (isBlankRange(src, cursor, end) || context?.interruptsParagraph(src.slice(cursor), 100, 'table')) break
      const line = src.slice(cursor, end)
      const cells = parseRow(line, context)
      if (cells.length < align.length) context?.consumeTokens(align.length - cells.length)
      while (cells.length < align.length) cells.push({ text: '', tokens: [] })
      if (cells.length > align.length) cells.splice(align.length)
      rows.push(cells)
      cursor = newline < 0 ? end : end + 1
      if (continuation) {
        const end = cursor, count = rows.length, cost = initialBudget - continuation.budget()
        continuation.retain(() => ({ kind: 'table', cursor: end, header, align, rows: rows.slice(0, count), cost } satisfies TableState))
      }
    }
    const raw = cursor === srcLen ? src : src.slice(0, cursor)

    return { token: { type: 'table', raw, header, align, rows }, raw }
  },
})
