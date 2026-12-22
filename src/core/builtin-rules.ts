/**
 * Internal trust registry for built-in block rules and tokenizer fast paths.
 * Never re-exported from any public package entry point.
 */

import type { BlockRule } from './types.js'

export interface BuiltinRuleSnapshot {
  readonly name: string
  readonly priority: BlockRule['priority']
  readonly tokenize: BlockRule['tokenize']
  readonly starts: BlockRule['starts']
}

const BUILTIN_BLOCK_RULES = new WeakMap<BlockRule, BuiltinRuleSnapshot>()
const TOKENIZER_TRUST_CHECKS = new WeakMap<object, () => boolean>()
const INLINE_CUSTOM_FLAGS = new WeakMap<object, boolean>()

/** Tag an unmodified built-in block rule for fast-path progress and graph checks. */
export function markBuiltinBlockRule<T extends BlockRule>(rule: T): T {
  BUILTIN_BLOCK_RULES.set(rule, {
    name: rule.name,
    priority: rule.priority,
    tokenize: rule.tokenize,
    starts: rule.starts,
  })
  return rule
}

/** Return the original snapshot if `rule` is an unmodified built-in rule. */
export function getTrustedBuiltinBlockRule(rule: BlockRule): BuiltinRuleSnapshot | undefined {
  const snapshot = BUILTIN_BLOCK_RULES.get(rule)
  if (
    !snapshot
    || rule.name !== snapshot.name
    || rule.priority !== snapshot.priority
    || rule.tokenize !== snapshot.tokenize
    || rule.starts !== snapshot.starts
  ) {
    return undefined
  }
  return snapshot
}

/** Register a live trust verifier for a Tokenizer instance without adding public fields. */
export function registerTokenizerTrustCheck(tokenizer: object, check: () => boolean): void {
  TOKENIZER_TRUST_CHECKS.set(tokenizer, check)
}

/** Re-verify that every rule in a Tokenizer is still an unmodified built-in rule. */
export function isTokenizerTrusted(tokenizer: object): boolean {
  const check = TOKENIZER_TRUST_CHECKS.get(tokenizer)
  return check !== undefined && check()
}

/** Register whether an InlineTokenizerBase instance has custom inline rules. */
export function registerInlineCustomFlag(tokenizer: object, hasCustom: boolean): void {
  INLINE_CUSTOM_FLAGS.set(tokenizer, hasCustom)
}

/** Check whether an InlineTokenizerBase instance has custom inline rules. */
export function inlineTokenizerHasCustomRules(tokenizer: object): boolean {
  return INLINE_CUSTOM_FLAGS.get(tokenizer) ?? true
}
