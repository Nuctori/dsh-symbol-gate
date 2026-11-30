/**
 * dsh-symbol-gate — the falsifier.
 *
 * The auditor is an anti-claim detector: it may only report what the diff it was
 * given directly supports. This module is the dual: it refutes findings that
 * contradict that same evidence, and it never invents a finding of its own.
 *
 * Two rules hold for every tier, including the ones not implemented yet:
 *
 *  - Refutation may only downgrade (blocker/major → minor), never delete. Losing
 *    a true blocker is unrecoverable; keeping a quiet minor is not.
 *  - A claim is only refuted when the evidence is *complete* for that claim. If
 *    the evidence cannot settle it, the tier abstains. Absence of proof is never
 *    treated as proof of absence — that is exactly how a gate goes silent.
 *
 * Tier 0 (here, zero dependencies, every language): self-consistency of the
 * evidence the auditor was handed. A finding that names a file this turn never
 * touched, or calls a symbol unused while the same hunk uses it, refutes itself.
 *
 * A provider (`options.refute`) is the seam for compiler/index-backed tiers
 * (TypeScript LanguageService, tree-sitter, an LSP server). It is optional by
 * design: when the host has no such capability it must abstain, which leaves
 * behaviour identical to a gate without a falsifier.
 *
 * @module dsh-symbol-gate/falsify
 */

/** Severities the gate acts on; only these are eligible for refutation. */
const BLOCKING = new Set(['blocker', 'major'])

/** Wording that makes a binding claim falsifiable against its own evidence. */
const UNUSED = /未使用|未被使用|没有被使用|unused/i

/** Reason text appended to a refuted finding; also what the trace reports. */
export const REFUTED = '已降级'

/**
 * Count whole-token occurrences of `symbol` in `text`.
 * @param {string} text
 * @param {string} symbol
 * @returns {number}
 */
export function occurrencesOf(text, symbol) {
  if (typeof text !== 'string' || typeof symbol !== 'string' || symbol.length === 0) return 0
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches = text.match(new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g'))
  return matches === null ? 0 : matches.length
}

/**
 * Tier 0: can the evidence this turn reject the finding outright?
 * @param {object} finding
 * @param {Array<{file: string, added: string, removed: string | null}>} changes
 * @returns {string | null} the refutation reason, or null when it abstains
 */
export function refutationOf(finding, changes) {
  if (finding === null || typeof finding !== 'object') return null
  const file = typeof finding.file === 'string' ? finding.file : ''
  if (file.length === 0) return null
  const change = changes.find((item) => item.file === file)
  if (change === undefined) return `所引路径不在本轮改动里（${file}）`
  if (finding.rule !== 'binding' || !UNUSED.test(String(finding.why ?? ''))) return null
  const symbol = typeof finding.symbol === 'string' ? finding.symbol : ''
  if (symbol.length === 0) return null
  const seen = occurrencesOf(change.added, symbol) + occurrencesOf(change.removed ?? '', symbol)
  if (seen < 2) return null
  return `判官称 ${symbol} 未被使用，但它在本轮改动里出现 ${seen} 次`
}

/**
 * Apply every available tier. Downgrades only; never reorders, never deletes.
 * @param {Array<object>} findings
 * @param {Array<object>} changes
 * @param {{refute?: (finding: object) => string | null}} [options]
 * @returns {Array<object>}
 */
export function falsify(findings, changes, options = {}) {
  if (!Array.isArray(findings) || findings.length === 0) return findings
  const evidence = Array.isArray(changes) ? changes : []
  return findings.map((finding) => {
    if (!BLOCKING.has(finding?.severity)) return finding
    const change = evidence.find((item) => item.file === finding.file)
    let reason = null
    /** A provider returning false has judged the claim; lower tiers must not re-decide. */
    let decided = false
    if (typeof options.refute === 'function') {
      try {
        const verdict = options.refute(finding, change)
        if (verdict === false) decided = true
        else reason = verdict ?? null
      } catch {
        reason = null // A broken tier must abstain, never drop the finding.
      }
    }
    if (!decided) reason ??= refutationOf(finding, evidence)
    if (typeof reason !== 'string' || reason.length === 0) return finding
    return { ...finding, severity: 'minor', why: `${finding.why}（${REFUTED}：${reason}）` }
  })
}
