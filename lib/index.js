/**
 * dsh-symbol-gate — the plugin row.
 *
 * Hangs on `agent/turn-stopping` only. Before a turn closes it collects that
 * turn's edit/write calls as diffs and asks one read-only subagent to audit
 * them against a fixed type-theory checklist. Blocker/major findings are
 * injected back and the main agent is steered to fix them; everything else —
 * including any judge failure — is a pass.
 *
 * @module dsh-symbol-gate
 */

import {
  DEFAULT_MUTATION_TOOLS,


  auditPrompt,
  createTurnBudget,
  extractTurnChanges,

  injectionOf,
  normalizeFindings,
  sessionEvents,
  steerHint,
  verdictOf,
} from './core.js'
import { createReviewer, turnScope, message } from './review-runtime.js'
import { createGitTurn, mergeChanges } from './git-turn.js'
import { falsify } from './falsify.js'
import { createSyntax } from './syntax.js'
import { createEdgeSearch } from './edges.js'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TRACE = process.env.DSH_GATE_TRACE !== '0'

/**
 * Diagnostic trace (temporary): on by default, off with DSH_GATE_TRACE=0.
 *
 * The pid is part of every line on purpose: the host and a test run append to
 * the same tmpdir file, and without it a fixture-driven `audit input` line is
 * indistinguishable from a real turn — which is exactly how a silent gate was
 * once misread as a working one.
 */
function trace(text) {
  if (!TRACE) return
  try {
    appendFileSync(join(tmpdir(), 'dsh-gate-trace.log'), `${new Date().toISOString()} symbol-gate[${process.pid}] ${text}\n`)
  } catch {
    // Diagnostics must never break the gate.
  }
}

export const name = 'symbol-gate'

const noticeMessage = (text) => message('dsh-symbol-gate', text)

const DEFAULTS = {
  /** Master switch. */
  enabled: true,
  /** Audit time budget. */
  timeoutMs: 15_000,
  /** Per-file diff budget. */
  maxFileChars: 4000,
  /** Whole-prompt diff budget. */
  maxTotalChars: 20000,
  /** Findings kept per audit. */
  maxFindings: 5,
  /** Tools whose calls carry a diff. */
  mutationTools: DEFAULT_MUTATION_TOOLS,
  /** Steer the main agent to fix on blocker/major; false keeps it inject-only. */
  steer: true,
  /** Refute findings that contradict their own evidence (downgrade, never drop). */
  falsify: true,
  /** Also report the four type-theoretic style rules (always minor, never blocks). */
  style: false,
}

/**
 * @param {object} ctx
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const turnBudget = createTurnBudget()
  const logger = ctx.logger

  const review = createReviewer(ctx, 'dsh-symbol-gate', cfg.timeoutMs)

  function deliver(agent, text) {
    agent.inject(noticeMessage(text))
    if (cfg.steer === true && typeof agent.steer === 'function') agent.steer(noticeMessage(steerHint()))
  }

  const gitTurn = createGitTurn(ctx, { gitTimeoutMs: 2000, gitMaxBytes: 8 * 1024 * 1024, gitMaxBuffer: 16 * 1024 * 1024, ...cfg })
  const syntax = createSyntax()
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    // Every agent keeps its own baseline: a subagent's writes happen in the same
    // working tree, and its turn is audited on its own account.
    if (cfg.enabled === true && step === 1 && !signal?.aborted && agent?.session?.header) {
      const start = sessionEvents(agent.session).findLast(e => e?.type === 'turn/start')
      if (Number.isSafeInteger(turn) && start?.data?.turn === turn) await gitTurn.start(agent, start.seq ?? turn, signal)
    }
    return next()
  })

  ctx.on('agent/turn-stopping', async ({ agent, signal, turn: turnNumber }) => {
    if (cfg.enabled !== true || agent === undefined || agent === null) return
    try {
      const events = sessionEvents(agent.session)
      const root = turnScope(ctx, agent, events, turnNumber)
      if (!root || signal?.aborted) return
      const turnId = root.id
      if (turnBudget.used(agent, turnId)) return
      const gitChanges = await gitTurn.changes(agent, turnId, signal)
      if (signal?.aborted || turnBudget.used(agent, turnId)) return
      // Git is authoritative only for paths it can see; everything else — ignored
      // files, paths outside the repository, a collection that failed — survives
      // through the tool payload instead of being skipped as "no net change".
      const extracted = extractTurnChanges(events, cfg).changes
      const changes = mergeChanges(gitChanges, extracted)
      if (changes.length === 0) {
        const names = events
          .filter((event) => event?.type === 'tool/call')
          .map((event) => event.data?.name)
          .slice(-8)
        trace(`no changes (git=${gitChanges === null ? gitTurn.reason?.() ?? 'unavailable' : gitChanges.changes.length}, tool=${extracted.length}); recent tools=${JSON.stringify(names)}`)
        return
      }
      trace(`audit input git=${gitChanges === null ? 'n/a' : gitChanges.changes.length} tool=${changes.length - (gitChanges?.changes.length ?? 0)}`)
      turnBudget.mark(agent, turnId)
      const userText = root.userText
      const prompt = auditPrompt({ userText, changes }, { style: cfg.style === true })
      const structured = await review(agent, prompt + '\n只输出 JSON 对象：{"findings":[{"rule":"effect","severity":"major","file":"...","line":1,"symbol":"...","why":"...","fix":"..."}]}；无发现时返回 {"findings":[]}。', signal)
      if (signal?.aborted) return
      const findings = normalizeFindings(structured, cfg.maxFindings)
      const kept = cfg.style === true ? findings : findings.filter((finding) => finding.rule !== 'style')
      // Refute against the evidence the auditor was given. Downgrades only, and
      // never before the blockers exist: a silent gate is the failure this guards.
      syntax.warm(changes.map((change) => change.file))
      // Two separate questions, two separate chains: `sameFile` may replace the
      // regex rule (false = it judged), the edge tier answers the cross-file one
      // on its own and is always asked.
      const edges = createEdgeSearch(gitChanges?.files)
      const verified = cfg.falsify === false
        ? kept
        : falsify(kept, changes, { sameFile: syntax.refute, refute: edges.refute })
      const refuted = kept.filter((finding, index) => finding.severity !== verified[index]?.severity).length
      if (refuted > 0) trace(`falsify: ${refuted} finding(s) downgraded`)
      const verdict = verdictOf(verified)
      trace(`audit result findings=${kept.length} blocker=${verified.filter((f) => f.severity === 'blocker').length} major=${verified.filter((f) => f.severity === 'major').length} refuted=${refuted} verdict=${verdict ? 'inject' : 'none'}`)
      if (!verdict) {
        if (refuted > 0) logger?.info?.(`dsh-symbol-gate: ${refuted} finding(s) refuted by their own evidence`)
        return
      }
      logger?.info?.(`dsh-symbol-gate: ${verified.length} finding(s) sent back`)
      deliver(agent, injectionOf(verified))
    } catch (error) {
      logger?.warn?.(`dsh-symbol-gate: gate skipped: ${String(error)}`)
    }
  })

  logger?.info?.('dsh-symbol-gate: installed (turn-stopping, read-only auditor)')
  trace('applied')
}
