/** Skip up to 3 leading spaces starting at `start`. Returns -1 if 4+ spaces or end of string. */
export function skipUpTo3Spaces(src: string, start = 0, end = src.length): number {
  let i = start
  if (i < end && src.charCodeAt(i) === 32) i++
  if (i < end && src.charCodeAt(i) === 32) i++
  if (i < end && src.charCodeAt(i) === 32) i++
  if (i >= end || src.charCodeAt(i) === 32) return -1
  return i
}

/** True if `src[start..end)` contains only spaces and tabs (or is empty). */
export function isBlankRange(src: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = src.charCodeAt(i)
    if (c !== 32 && c !== 9) return false
  }
  return true
}

/** Trim leading spaces and tabs from a single line using char codes. */
export function trimLeadingSpacesTabs(line: string): string {
  const len = line.length
  let start = 0
  while (start < len) {
    const c = line.charCodeAt(start)
    if (c !== 32 && c !== 9) break
    start++
  }
  return start === 0 ? line : line.slice(start)
}

/** Trim trailing spaces, tabs, and newlines using char codes. */
export function trimTrailingSpacesTabsNewlines(text: string): string {
  let end = text.length
  while (end > 0) {
    const c = text.charCodeAt(end - 1)
    if (c !== 32 && c !== 9 && c !== 10) break
    end--
  }
  return end === text.length ? text : text.slice(0, end)
}

/** Compute indentation of `src[start..end)` without slicing. */
export function indentationAt(src: string, start: number, end: number, column = 0): number {
  if (start >= end) return 0
  const c0 = src.charCodeAt(start)
  if (c0 !== 32 && c0 !== 9) return 0
  const initial = column
  for (let i = start; i < end; i++) {
    const c = src.charCodeAt(i)
    if (c === 32) column++
    else if (c === 9) column += 4 - (column & 3)
    else break
  }
  return column - initial
}

/** Markdown indentation uses four-column tab stops. */
export function indentation(line: string, column = 0): number {
  const len = line.length
  if (len === 0) return 0
  const c0 = line.charCodeAt(0)
  if (c0 !== 32 && c0 !== 9) return 0
  const start = column
  for (let i = 0; i < len; i++) {
    const c = line.charCodeAt(i)
    if (c === 32) column++
    else if (c === 9) column += 4 - (column & 3)
    else break
  }
  return column - start
}

/** Remove indentation, preserving the unused part of a tab as spaces. */
export function stripIndent(line: string, count: number, column = 0): string {
  if (count <= 0) return line
  const len = line.length
  if (len === 0) return line
  const c0 = line.charCodeAt(0)
  if (c0 !== 32 && c0 !== 9) return line
  let index = 0
  const target = column + count
  while (column < target && index < len) {
    const c = line.charCodeAt(index)
    if (c !== 32 && c !== 9) break
    column += c === 9 ? 4 - (column & 3) : 1
    index++
  }
  if ((target & 3) !== 0) {
    while (index < len) {
      const c = line.charCodeAt(index)
      if (c !== 32 && c !== 9) break
      column += c === 9 ? 4 - (column & 3) : 1
      index++
    }
  }
  const extra = column - target
  if (extra > 0) return ' '.repeat(extra) + line.slice(index)
  return index === 0 ? line : line.slice(index)
}
