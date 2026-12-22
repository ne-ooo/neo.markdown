import type { InlineToken, TextToken } from './types.js'
import { consumeTokenBudget, releaseTokenBudget, type TokenBudget } from './token-budget.js'
import { editableText, type InlineTokenMeasure } from './custom-tokens.js'

export interface EmphasisDelimiter {
  index: number
  start: number
  length: number
  char: string
  open: boolean
  close: boolean
}
interface Node { token: InlineToken; previous?: Node; next?: Node; depth: number }
interface Delimiter extends EmphasisDelimiter { node: Node; previous?: Delimiter; next?: Delimiter; originalLength: number }

const ASCII_SPACE = 1
const ASCII_PUNCT = 2
const ASCII_FLAGS = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128)
  table[9] = ASCII_SPACE
  table[10] = ASCII_SPACE
  table[11] = ASCII_SPACE
  table[12] = ASCII_SPACE
  table[13] = ASCII_SPACE
  table[32] = ASCII_SPACE
  for (let i = 33; i <= 47; i++) table[i] = ASCII_PUNCT
  for (let i = 58; i <= 64; i++) table[i] = ASCII_PUNCT
  for (let i = 91; i <= 96; i++) table[i] = ASCII_PUNCT
  for (let i = 123; i <= 126; i++) table[i] = ASCII_PUNCT
  return table
})()

const UNICODE_SPACE = /\s/u
const UNICODE_PUNCT = /[\p{P}\p{S}]/u

export function delimiterFlags(source: string, start: number, length: number) {
  let beforeSpace: boolean
  let beforePunctuation: boolean
  if (start === 0) {
    beforeSpace = true
    beforePunctuation = false
  } else {
    const prevCode = source.charCodeAt(start - 1)
    if (prevCode < 128) {
      const flags = ASCII_FLAGS[prevCode]
      beforeSpace = flags === ASCII_SPACE
      beforePunctuation = flags === ASCII_PUNCT
    } else {
      const previous = Array.from(source.slice(Math.max(0, start - 2), start)).at(-1) ?? ''
      beforeSpace = !previous || UNICODE_SPACE.test(previous)
      beforePunctuation = UNICODE_PUNCT.test(previous)
    }
  }

  let afterSpace: boolean
  let afterPunctuation: boolean
  const nextIndex = start + length
  if (nextIndex >= source.length) {
    afterSpace = true
    afterPunctuation = false
  } else {
    const nextCode = source.charCodeAt(nextIndex)
    if (nextCode < 128) {
      const flags = ASCII_FLAGS[nextCode]
      afterSpace = flags === ASCII_SPACE
      afterPunctuation = flags === ASCII_PUNCT
    } else {
      const next = String.fromCodePoint(source.codePointAt(nextIndex) ?? 32)
      afterSpace = UNICODE_SPACE.test(next)
      afterPunctuation = UNICODE_PUNCT.test(next)
    }
  }

  const left = !afterSpace && (!afterPunctuation || beforeSpace || beforePunctuation)
  const right = !beforeSpace && (!beforePunctuation || afterSpace || afterPunctuation)
  return source.charCodeAt(start) === 95
    ? { open: left && (!right || beforePunctuation), close: right && (!left || afterPunctuation) }
    : { open: left, close: right }
}

/**
 * Resolve delimiter runs on linked lists, including CommonMark's rule of three.
 * `tokens` are already charged to `budget`: emphasis and strong wrappers are
 * charged as they are built, and tokens return to it as adjacent text merges
 * and used-up delimiter runs go away.
 */
/**
 * Merges adjacent text. A token a custom rule returns may be shared, so the
 * first of a run is copied once if it is a plain object, and the copy takes
 * the rest; a text token with children, which merging would drop, stays
 * apart.
 */
function mergeText(tokens: InlineToken[], budget?: TokenBudget): InlineToken[] {
  const len = tokens.length
  if (len <= 1) return tokens
  let needsMerge = false
  for (let i = 1; i < len; i++) {
    const prev = tokens[i - 1]
    const curr = tokens[i]
    if (prev.type === 'text' && curr.type === 'text' && !('tokens' in prev) && !('tokens' in curr)) {
      needsMerge = true
      break
    }
  }
  if (!needsMerge) return tokens

  const result: InlineToken[] = []
  let owned: TextToken | undefined
  for (let i = 0; i < len; i++) {
    const token = tokens[i]
    const previous = result.length > 0 ? result[result.length - 1] : undefined
    if (previous?.type === 'text' && token.type === 'text' && !('tokens' in previous) && !('tokens' in token)) {
      if (previous !== owned) {
        owned = editableText(previous)
        result[result.length - 1] = owned
      }
      owned.raw += token.raw
      owned.text += token.text
      releaseTokenBudget(budget)
    } else {
      result.push(token)
    }
  }
  return result
}

export function resolveEmphasis(tokens: InlineToken[], runs: EmphasisDelimiter[], source: string, budget?: TokenBudget, maxDepth = 32,
  customMeasures?: Pick<WeakMap<object, InlineTokenMeasure>, 'get'>): InlineToken[] {
  if (runs.length === 0) return mergeText(tokens, budget)
  const head: Node = { token: { type: 'text', raw: '', text: '' }, depth: 0 }
  const nodes: Node[] = []
  let tail = head
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    let depth = 0
    const rootMeasure = customMeasures?.get(token)
    if (rootMeasure) {
      depth = rootMeasure.depth
    } else if ('tokens' in token && token.tokens.length > 0) {
      const pending: Array<{ token: InlineToken; depth: number }> = [{ token, depth: 0 }]
      while (pending.length) {
        const current = pending.pop()!
        // A custom rule's token was measured as it was built: walking it would
        // go over a shared token once per path to it.
        const measure = customMeasures?.get(current.token)
        if (measure) {
          depth = Math.max(depth, current.depth + measure.depth)
          continue
        }
        depth = Math.max(depth, current.depth)
        // Only whether the depth passes maxDepth matters.
        if ('tokens' in current.token && current.depth <= maxDepth) {
          for (const child of current.token.tokens) pending.push({ token: child, depth: current.depth + 1 })
        }
      }
    }
    const node: Node = { token, previous: tail, depth }
    tail.next = node; tail = node; nodes.push(node)
  }
  const runCount = runs.length
  const delimiters: Delimiter[] = []
  for (let i = 0; i < runCount; i++) {
    const run = runs[i]
    delimiters.push({
      index: run.index,
      start: run.start,
      length: run.length,
      char: run.char,
      open: run.open,
      close: run.close,
      originalLength: run.length,
      node: nodes[run.index],
    })
  }
  for (let index = 0; index < runCount; index++) {
    delimiters[index].previous = delimiters[index - 1]
    delimiters[index].next = delimiters[index + 1]
  }
  function remove(run: Delimiter) {
    if (run.previous) run.previous.next = run.next
    if (run.next) run.next.previous = run.previous
  }
  let bottoms: Int32Array | undefined
  let closer: Delimiter | undefined = delimiters[0]
  while (closer) {
    if (!closer.close) { closer = closer.next; continue }
    const key = (closer.char === '_' ? 6 : 0) + (closer.open ? 3 : 0) + (closer.originalLength % 3)
    const bottom = bottoms ? bottoms[key] : -1
    let opener = closer.previous
    while (opener && opener.start > bottom) {
      if (opener.open && opener.char === closer.char && !(
        (opener.close || closer.open)
        && (opener.originalLength + closer.originalLength) % 3 === 0
        && (opener.originalLength % 3 !== 0 || closer.originalLength % 3 !== 0)
      )) break
      opener = opener.previous
    }
    if (!opener || opener.start <= bottom) {
      if (!bottoms) {
        bottoms = new Int32Array(12)
        bottoms.fill(-1)
      }
      bottoms[key] = closer.previous?.start ?? -1
      const next = closer.next
      if (!closer.open) remove(closer)
      closer = next
      continue
    }
    const use = opener.length >= 2 && closer.length >= 2 ? 2 : 1
    const children: InlineToken[] = []
    let depth = 1
    for (let node = opener.node.next; node && node !== closer.node; node = node.next) {
      children.push(node.token); depth = Math.max(depth, node.depth + 1)
    }
    for (let run = opener.next; run && run !== closer;) {
      const next = run.next; remove(run); run = next
    }
    // Leave the remaining runs literal at the nesting limit. Repeatedly
    // searching or rebuilding larger outer subtrees would waste work and tokens.
    if (depth > maxDepth) break
    const start = opener.start + opener.length - use
    const end = closer.start + use
    const raw = source.slice(start, end)
    const wrapper: Node = {
      token: { type: use === 2 ? 'strong' : 'em', raw,
        text: source.slice(start + use, end - use), tokens: children },
      depth, previous: opener.node, next: closer.node,
    }
    consumeTokenBudget(budget)
    opener.node.next = wrapper; closer.node.previous = wrapper
    opener.length -= use; closer.length -= use; closer.start += use
    if (!opener.length) {
      opener.node.previous!.next = wrapper; wrapper.previous = opener.node.previous; remove(opener)
      releaseTokenBudget(budget)
    } else {
      opener.node.token.raw = opener.node.token.raw.slice(0, -use)
      if (opener.node.token.type === 'text') opener.node.token.text = opener.node.token.raw
    }
    if (!closer.length) {
      wrapper.next = closer.node.next
      if (closer.node.next) closer.node.next.previous = wrapper
      const next = closer.next; remove(closer); closer = next
      releaseTokenBudget(budget)
    } else {
      closer.node.token.raw = closer.node.token.raw.slice(use)
      if (closer.node.token.type === 'text') closer.node.token.text = closer.node.token.raw
    }
  }
  const resolved: InlineToken[] = []
  for (let node = head.next; node; node = node.next) resolved.push(node.token)
  return mergeText(resolved, budget)
}
