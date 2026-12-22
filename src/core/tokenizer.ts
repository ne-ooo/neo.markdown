/**
 * Generic block tokenizer.
 *
 * Built-in Markdown rules live in `../blocks/rules.ts`. This engine only
 * orders, validates, and composes the rules supplied by a parser entry point.
 */

import type {
  BlockRule,
  BlockRuleContext,
  BlockToken,
  LazyLineSet,
  ParserOptions,
} from './types.js'
import { consumeTokenBudget, type TokenBudget } from './token-budget.js'
import {
  getTrustedBuiltinBlockRule,
  registerTokenizerTrustCheck,
  type BuiltinRuleSnapshot,
} from './builtin-rules.js'

interface InternalBlockRule {
  rule: BlockRule
  priority: number
  order: number
  snapshot: BuiltinRuleSnapshot | undefined
}

/** Internal top-level reset point. Positions refer to normalized Markdown. */
export interface BlockCheckpoint {
  start: number
  end: number
  dependencyEnd: number
  budgetCost: number
  /** Nested content the block tokenized, which a reuse spends again. */
  nestedCost: number
  /** Whether the nested-work bound flattened part of the block. */
  nestedRefused: boolean
  token?: BlockToken
  continuation?: unknown
}

/**
 * Nested content a document may still tokenize. A reused block spends what
 * it spent when it was tokenized, so each block sees what a fresh parse
 * would leave it.
 */
export interface NestedWork {
  remaining: number
  refusals: number
}

/** The nested work a document of `length` code units may do. */
export function createNestedWork(length: number): NestedWork {
  return { remaining: Math.max(NESTED_WORK_FACTOR * length, MIN_NESTED_WORK), refusals: 0 }
}

export type BlockResume = (src: string, start: number, budget: TokenBudget | undefined,
  checkpoint: (point: BlockCheckpoint) => boolean, continuations?: BlockContinuationFactory,
  work?: NestedWork) => BlockToken[]
export interface BlockContinuationScope {
  context: NonNullable<BlockRuleContext['continuation']>
  finish(): unknown
  tokenize(src: string, depth: number, lazy: LazyLineSet | undefined, key: number, resume: BlockResume): BlockToken[]
}
export type BlockContinuationFactory = (cursor: number, readThrough: () => number) => BlockContinuationScope | undefined

export function normalizeMarkdown(src: string): string {
  const text = src.indexOf('\r') === -1 && src.indexOf('\0') === -1
    ? src
    : src.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\0/g, '\ufffd')
  return text.length > 0 && text.charCodeAt(text.length - 1) !== 10 ? text + '\n' : text
}

const DEFAULT_MAX_NESTING_DEPTH = 100
const HARD_MAX_NESTING_DEPTH = 100
const DEFAULT_CUSTOM_PRIORITY = 150
/**
 * How much nested content a document may tokenize: 8 times its length, and
 * at least 4,000,000 code units, which covers 100 levels of 40,000.
 */
export const NESTED_WORK_FACTOR = 8
export const MIN_NESTED_WORK = 4_000_000

/** Parse Markdown into block tokens using only the supplied rules. */
export class Tokenizer {
  private readonly options: Readonly<ParserOptions>
  private readonly rules: InternalBlockRule[]
  private readonly interruptingRules: InternalBlockRule[]
  private readonly plainStartRules: InternalBlockRule[]
  private readonly initiallyAllBuiltin: boolean
  private readonly fastPlainParagraph: boolean
  private readonly maxNestingDepth: number
  private nestedWork: NestedWork | undefined

  constructor(
    options: ParserOptions = {},
    blockRules: BlockRule[] = [],
    customRules: BlockRule[] = []
  ) {
    this.options = options
    this.maxNestingDepth = this.resolveMaxNestingDepth(options.maxNestingDepth)
    this.rules = this.buildRules(blockRules, customRules)
    this.interruptingRules = this.rules.filter((candidate) => candidate.rule.starts !== undefined)
    this.initiallyAllBuiltin = customRules.length === 0
      && this.rules.every((candidate) => candidate.snapshot !== undefined)
    this.fastPlainParagraph = this.initiallyAllBuiltin
      && this.rules.some((candidate) => candidate.rule.name === 'paragraph')
    this.plainStartRules = this.initiallyAllBuiltin
      ? this.rules.filter((candidate) => {
          const name = candidate.rule.name
          return name === 'paragraph' || name === 'setextHeading' || (name === 'table' && options.gfm === true)
        })
      : this.rules
    registerTokenizerTrustCheck(this, () => this.areRulesStillTrusted())
  }

  private areRulesStillTrusted(): boolean {
    if (!this.initiallyAllBuiltin) return false
    const rules = this.rules
    for (let i = 0; i < rules.length; i++) {
      const candidate = rules[i]
      const snap = candidate.snapshot!
      const rule = candidate.rule
      if (
        rule.tokenize !== snap.tokenize
        || rule.starts !== snap.starts
        || rule.name !== snap.name
        || rule.priority !== snap.priority
      ) {
        return false
      }
    }
    return true
  }

  private resolveMaxNestingDepth(configuredDepth: number | undefined): number {
    if (configuredDepth === undefined) return DEFAULT_MAX_NESTING_DEPTH
    if (!Number.isSafeInteger(configuredDepth) || configuredDepth < 0) {
      return DEFAULT_MAX_NESTING_DEPTH
    }
    return Math.min(configuredDepth, HARD_MAX_NESTING_DEPTH)
  }

  private buildRules(blockRules: BlockRule[], customRules: BlockRule[]): InternalBlockRule[] {
    const resolved: InternalBlockRule[] = blockRules.map((rule, order) => ({
      rule,
      priority: typeof rule.priority === 'number' && Number.isFinite(rule.priority)
        ? rule.priority
        : DEFAULT_CUSTOM_PRIORITY,
      order,
      snapshot: getTrustedBuiltinBlockRule(rule),
    }))

    for (const rule of customRules) {
      resolved.push({
        rule,
        priority: this.resolveRulePriority(rule, resolved),
        order: resolved.length,
        snapshot: undefined,
      })
    }

    return resolved.sort((left, right) => (
      right.priority - left.priority || left.order - right.order
    ))
  }

  private resolveRulePriority(rule: BlockRule, existing: InternalBlockRule[]): number {
    if (rule.priority === undefined) return DEFAULT_CUSTOM_PRIORITY
    if (typeof rule.priority === 'number') {
      return Number.isFinite(rule.priority) ? rule.priority : DEFAULT_CUSTOM_PRIORITY
    }

    const separator = rule.priority.indexOf(':')
    const position = rule.priority.slice(0, separator)
    const targetName = rule.priority.slice(separator + 1)
    const target = existing.find((candidate) => candidate.rule.name === targetName)
    if (!target) return DEFAULT_CUSTOM_PRIORITY
    return position === 'before' ? target.priority + 1 : target.priority - 1
  }

  /** Tokenize a complete Markdown document. */
  tokenize(src: string, tokenBudget?: TokenBudget): BlockToken[] {
    return this.withNestedWork(src, () => this.tokenizeInternal(src, 0, tokenBudget))
  }

  /**
   * Internal experimental entry. Resume at a previously observed top-level
   * boundary, with the nested work blocks reused before it left.
   */
  resume(src: string, start: number, tokenBudget: TokenBudget | undefined,
    checkpoint: (point: BlockCheckpoint) => boolean, continuations?: BlockContinuationFactory,
    work?: NestedWork): BlockToken[] {
    return this.withNestedWork(src, () =>
      this.tokenizeInternal(src, 0, tokenBudget, undefined, start, checkpoint, continuations), work)
  }

  /**
   * Containers tokenize their content again at each level, so a document
   * nested deep around a long body did that much work, and held each level's
   * content at once: 256 KB under 99 blockquotes took 680 MB. A document may
   * tokenize at most NESTED_WORK_FACTOR times its length, or MIN_NESTED_WORK,
   * as nested content.
   */
  private withNestedWork<T>(src: string, tokenize: () => T, work = createNestedWork(src.length)): T {
    const previous = this.nestedWork
    this.nestedWork = work
    try {
      return tokenize()
    } finally {
      this.nestedWork = previous
    }
  }

  private tokenizeInternal(
    src: string,
    depth: number,
    tokenBudget?: TokenBudget,
    lazyLines?: LazyLineSet,
    start = 0,
    checkpoint?: (point: BlockCheckpoint) => boolean,
    continuations?: BlockContinuationFactory
  ): BlockToken[] {
    const markdown = normalizeMarkdown(src)
    const mdLen = markdown.length
    const rules = this.rules
    const ruleCount = rules.length

    const tokens: BlockToken[] = []
    let cursor = start

    // Fast path for non-incremental, non-lazy tokenization when all rules are
    // unmodified built-ins: share one context object across blocks in this level
    // and dispatch plain-text starts directly without touching custom-rule hooks.
    const rulesTrusted = this.areRulesStillTrusted()
    if (rulesTrusted && !checkpoint && !continuations && !lazyLines) {
      let sharedContext: BlockRuleContext | undefined
      const fastPlain = this.fastPlainParagraph
      while (cursor < mdLen) {
        const c0 = markdown.charCodeAt(cursor)
        if (c0 === 10) {
          cursor++
          continue
        }

        // Fast path: a plain non-syntax starting char can only match table,
        // setextHeading, or paragraph; when single-line (followed by EOF or
        // blank line), it is guaranteed to be a single-line paragraph.
        const isPlainStart = c0 > 62 && c0 !== 91 && c0 !== 95 && c0 !== 96 && c0 !== 126
        if (fastPlain && isPlainStart) {
          const nl = markdown.indexOf('\n', cursor)
          const lineEnd = nl === -1 ? mdLen : nl
          if (nl === -1 || nl + 1 >= mdLen || markdown.charCodeAt(nl + 1) === 10) {
            let textEnd = lineEnd
            while (textEnd > cursor) {
              const tc = markdown.charCodeAt(textEnd - 1)
              if (tc !== 32 && tc !== 9) break
              textEnd--
            }
            const raw = cursor === 0 && lineEnd === mdLen ? markdown : markdown.slice(cursor, lineEnd)
            const text = textEnd === lineEnd ? raw : markdown.slice(cursor, textEnd)
            consumeTokenBudget(tokenBudget)
            tokens.push({ type: 'paragraph', raw, text, tokens: [] })
            cursor = nl === -1 ? mdLen : nl + 1
            continue
          }
        }

        const remaining = cursor === 0 ? markdown : markdown.slice(cursor)
        sharedContext ??= this.createSimpleContext(depth, tokenBudget)
        let consumed = 0
        const activeRules = isPlainStart ? this.plainStartRules : rules
        const activeCount = activeRules.length

        for (let i = 0; i < activeCount; i++) {
          const candidate = activeRules[i]
          const result = candidate.snapshot!.tokenize(remaining, this.options, sharedContext)
          if (!result) continue

          consumeTokenBudget(tokenBudget)
          tokens.push(result.token)
          consumed = result.raw.length
          break
        }

        cursor += consumed || 1
      }
      return tokens
    }

    let checkpointStart = start
    let previousBudget = tokenBudget?.remaining ?? 0
    let previousNested = this.nestedWork?.remaining ?? 0
    let previousRefusals = this.nestedWork?.refusals ?? 0
    let dependencyEnd = start
    const nestedSpent = () => ({
      nestedCost: previousNested - (this.nestedWork?.remaining ?? 0),
      nestedRefused: (this.nestedWork?.refusals ?? 0) !== previousRefusals,
    })

    while (cursor < mdLen) {
      if (markdown.charCodeAt(cursor) === 10) {
        cursor++
        continue
      }

      const remaining = cursor === 0 ? markdown : markdown.slice(cursor)
      const observe = checkpoint ? (end: number) => { dependencyEnd = Math.max(dependencyEnd, Math.min(mdLen + 1, cursor + end)) } : undefined
      // Every built-in start probe reads at most two lines. Longer reads report their own dependencies.
      if (observe) {
        const first = remaining.indexOf('\n')
        const second = first < 0 ? -1 : remaining.indexOf('\n', first + 1)
        observe(second < 0 ? remaining.length + 1 : second + 1)
      }
      const scope = continuations?.(cursor, () => dependencyEnd - cursor)
      const context = this.createContext(depth, tokenBudget, cursor, lazyLines, observe, remaining.length, scope)
      let consumed = 0
      let token: BlockToken | undefined

      for (let i = 0; i < ruleCount; i++) {
        const candidate = rules[i]
        const result = candidate.rule.tokenize(remaining, this.options, context)
        if (!result) continue

        this.assertProgress(candidate.rule.name, remaining, result.raw)
        consumeTokenBudget(tokenBudget)
        tokens.push(result.token)
        token = result.token
        consumed = result.raw.length
        break
      }

      // A parser with a selective rule set can intentionally leave syntax
      // unmatched. Advance one code unit so malformed/custom input terminates.
      cursor += consumed || 1
      if (checkpoint && token) {
        const point = { start: checkpointStart, end: cursor, dependencyEnd: Math.max(dependencyEnd, cursor + 1),
          budgetCost: previousBudget - (tokenBudget?.remaining ?? 0), ...nestedSpent(), token,
          ...(scope ? { continuation: scope.finish() } : {}) }
        if (checkpoint(point)) return tokens
        checkpointStart = cursor
        previousBudget = tokenBudget?.remaining ?? 0
        previousNested = this.nestedWork?.remaining ?? 0
        previousRefusals = this.nestedWork?.refusals ?? 0
        dependencyEnd = cursor
      }
    }

    if (checkpoint && checkpointStart < cursor) checkpoint({ start: checkpointStart, end: cursor,
      dependencyEnd: mdLen + 1, budgetCost: previousBudget - (tokenBudget?.remaining ?? 0), ...nestedSpent() })

    return tokens
  }

  private createSimpleContext(depth: number, tokenBudget?: TokenBudget): BlockRuleContext {
    return {
      depth,
      maxNestingDepth: this.maxNestingDepth,
      tokenize: (src, nestedDepth, lazy) => this.tokenizeInternal(src, nestedDepth, tokenBudget, lazy),
      isLazyLine: () => false,
      reserveNested: (length) => {
        const work = this.nestedWork
        if (!work) return true
        if (work.remaining < length) {
          work.refusals++
          return false
        }
        work.remaining -= length
        return true
      },
      interruptsParagraph: (src, paragraphPriority, excludedRule) =>
        this.interruptsParagraph(src, paragraphPriority, excludedRule),
      consumeTokens: (count = 1) => consumeTokenBudget(tokenBudget, count),
    }
  }

  private createContext(depth: number, tokenBudget?: TokenBudget, cursor = 0, lazyLines?: LazyLineSet,
    observe?: (end: number) => void, length = 0, scope?: BlockContinuationScope): BlockRuleContext {
    return {
      depth,
      maxNestingDepth: this.maxNestingDepth,
      tokenize: (src, nestedDepth, lazy, key = 0) => scope
        ? scope.tokenize(src, nestedDepth, lazy, key, (source, start, budget, checkpoint, continuations) =>
          this.tokenizeInternal(source, nestedDepth, budget, lazy, start, checkpoint, continuations))
        : this.tokenizeInternal(src, nestedDepth, tokenBudget, lazy),
      isLazyLine: (offset) => lazyLines?.has(cursor + offset) ?? false,
      reserveNested: (length) => {
        const work = this.nestedWork
        if (!work) return true
        if (work.remaining < length) {
          work.refusals++
          return false
        }
        work.remaining -= length
        return true
      },
      interruptsParagraph: (src, paragraphPriority, excludedRule) => {
        if (observe) {
          const first = src.indexOf('\n')
          const second = first < 0 ? -1 : src.indexOf('\n', first + 1)
          observe(length - src.length + (second < 0 ? src.length + 1 : second + 1))
        }
        return this.interruptsParagraph(src, paragraphPriority, excludedRule)
      },
      consumeTokens: (count = 1) => consumeTokenBudget(tokenBudget, count),
      ...(observe ? { dependOn: observe } : {}),
      ...(scope ? { continuation: scope.context } : {}),
    }
  }

  private interruptsParagraph(src: string, paragraphPriority: number, excludedRule?: string): boolean {
    const trusted = this.areRulesStillTrusted()
    if (trusted && paragraphPriority >= 100) {
      // Quick reject for unmodified built-in rules when the first non-space char
      // cannot begin any interrupting block (code, heading, hr, blockquote, list, html)
      // and line 2 cannot begin a GFM table delimiter row.
      let pos = 0
      const len = src.length
      if (pos < len && src.charCodeAt(pos) === 32) pos++
      if (pos < len && src.charCodeAt(pos) === 32) pos++
      if (pos < len && src.charCodeAt(pos) === 32) pos++
      if (pos < len && src.charCodeAt(pos) !== 32) {
        const c = src.charCodeAt(pos)
        // Only these chars can start code/heading/hr/blockquote/list (including 01.)/html
        if (
          c !== 35 && c !== 42 && c !== 43 && c !== 45 && c !== 48 && c !== 49 // # * + - 0 1
          && c !== 60 && c !== 62 && c !== 95 && c !== 96 && c !== 126 // < > _ ` ~
        ) {
          // Only GFM table could still interrupt if enabled and not excluded
          if (this.options.gfm !== true || excludedRule === 'table') {
            return false
          }
          const nl = src.indexOf('\n')
          if (nl < 1 || nl + 1 >= len) return false
          let p2 = nl + 1
          while (p2 < len && src.charCodeAt(p2) === 32) p2++
          if (p2 >= len) return false
          const c2 = src.charCodeAt(p2)
          if (c2 !== 124 && c2 !== 45 && c2 !== 58) return false // | - :
        }
      }
    }
    const rules = trusted ? this.interruptingRules : this.rules
    const len = rules.length
    for (let i = 0; i < len; i++) {
      const candidate = rules[i]
      if (candidate.priority <= paragraphPriority) break
      if (candidate.rule.name === excludedRule) continue
      const starts = trusted ? candidate.snapshot!.starts : candidate.rule.starts
      if (starts?.call(candidate.rule, src, this.options)) return true
    }
    return false
  }

  private assertProgress(ruleName: string, src: string, raw: string): void {
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new TypeError(`Block rule "${ruleName}" must consume a non-empty prefix`)
    }
    if (!src.startsWith(raw)) {
      throw new TypeError(`Block rule "${ruleName}" returned raw text that is not a source prefix`)
    }
  }
}
