import type { BlockRuleContext } from '../core/types.js'
import { indentation, isBlankRange, skipUpTo3Spaces, stripIndent } from './whitespace.js'

/** Fast check whether `src` at `start` can possibly begin a list marker. */
export function mayStartListMarker(src: string, start = 0, end = src.length): boolean {
  const pos = skipUpTo3Spaces(src, start, end)
  if (pos < 0) return false
  const c = src.charCodeAt(pos)
  return c === 45 || c === 42 || c === 43 || (c >= 48 && c <= 57) // - * + 0-9
}

export function listMarker(line: string) {
  const len = line.length
  const pos = skipUpTo3Spaces(line, 0, len)
  if (pos < 0) return null

  const c = line.charCodeAt(pos)
  let column: number
  let ordered: boolean
  let marker: string
  if (c === 45 || c === 42 || c === 43) { // - * +
    column = pos + 1
    ordered = false
    marker = c === 45 ? '-' : c === 42 ? '*' : '+'
  } else if (c >= 48 && c <= 57) { // 0-9
    let d = pos + 1
    const maxD = Math.min(len, pos + 9)
    while (d < maxD) {
      const dc = line.charCodeAt(d)
      if (dc < 48 || dc > 57) break
      d++
    }
    if (d >= len) return null
    const delim = line.charCodeAt(d)
    if (delim !== 46 && delim !== 41) return null // . or )
    column = d + 1
    ordered = true
    marker = line.slice(pos, column)
  } else {
    return null
  }

  if (column < len) {
    const after = line.charCodeAt(column)
    if (after === 32) {
      // Fast path: single space followed by a non-whitespace char (common list item)
      if (column + 1 < len) {
        const next = line.charCodeAt(column + 1)
        if (next !== 32 && next !== 9 && next !== 10) {
          return {
            indent: pos,
            marker,
            ordered,
            contentIndent: column + 1,
            text: line.slice(column + 1),
          }
        }
      }
    } else if (after !== 9 && after !== 10) {
      return null
    }
  }

  const rest = line.slice(column)
  const spaces = indentation(rest, column)
  const padding = isBlankRange(rest, 0, rest.length) || spaces > 4 ? 1 : spaces
  return {
    indent: pos,
    marker,
    ordered,
    contentIndent: column + padding,
    text: stripIndent(rest, padding, column),
  }
}

/** Track whether a container's current leaf can accept a lazy paragraph line. */
export class ParagraphState {
  open = false
  private fence: string | undefined
  constructor(previous?: { open: boolean; fence?: string }) {
    if (previous) { this.open = previous.open; this.fence = previous.fence }
  }
  snapshot(): { open: boolean; fence?: string } { return { open: this.open, fence: this.fence } }
  feed(input: string): void {
    let line = input
    // Fast path for ordinary plain-text lines outside a fence
    if (!this.fence && line.length > 0) {
      const c0 = line.charCodeAt(0)
      if (
        c0 > 62
        && c0 !== 95 && c0 !== 96 && c0 !== 126 // _ ` ~
      ) {
        this.open = true
        return
      }
    }
    // Prefix removal is iterative and bounded by the source length.
    while (true) {
      const pos = skipUpTo3Spaces(line)
      if (pos >= 0) {
        const c = line.charCodeAt(pos)
        if (c === 62) { // '>'
          line = stripIndent(line.slice(pos + 1), 1, pos + 1)
          continue
        }
        if (c === 45 || c === 42 || c === 43 || (c >= 48 && c <= 57)) {
          const marker = listMarker(line)
          if (marker) { line = marker.text; continue }
        }
      }
      break
    }
    if (this.fence) {
      const pos = skipUpTo3Spaces(line)
      if (pos >= 0) {
        const c = line.charCodeAt(pos)
        if (c === 96 || c === 126) {
          const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)
          if (close && close[1][0] === this.fence[0] && close[1].length >= this.fence.length) this.fence = undefined
        }
      }
      this.open = false
      return
    }
    if (isBlankRange(line, 0, line.length)) {
      this.open = false
      return
    }
    const pos = skipUpTo3Spaces(line)
    if (pos < 0) {
      if (!this.open && indentation(line) >= 4) return
      this.open = true
      return
    }
    const first = line.charCodeAt(pos)
    if (first === 96 || first === 126) { // ` or ~
      const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
        this.fence = fence[1]; this.open = false; return
      }
    } else if (first === 35 || first === 42 || first === 95 || first === 45) { // # * _ -
      if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|(?:-[ \t]*){3,}$)/.test(line)) {
        this.open = false; return
      }
    }
    if (this.open && (first === 61 || first === 45)) { // = or -
      if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) { this.open = false; return }
    }
    if (!this.open && indentation(line) >= 4) return
    this.open = true
  }
}

/**
 * The depth to tokenize a container's content at: one level deeper, or
 * `maxNestingDepth`, where no container nests, once the document has
 * tokenized as much nested content as it may.
 */
export function nestedDepth(context: BlockRuleContext, content: string): number {
  return context.reserveNested?.(content.length) === false ? context.maxNestingDepth : context.depth + 1
}
