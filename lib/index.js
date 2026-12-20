/**
 * dsh-symbol-gate — the plugin row.
 *
 * Takes a Git baseline at pre-step. Before a turn closes it collects that
 * turn's edit/write calls as diffs and asks one read-only subagent to audit
 * them against a fixed type-theory checklist. Blocker/major findings are
 * injected back and the main agent is steered to fix them; everything else —
 * including any judge failure — is a pass.
 *
 * @module dsh-symbol-gate
 */

import {
  DEFAULT_MUTATION_TOOLS,
  ALL_RULE_IDS,


  auditPrompt,
  createTurnBudget,
  extractTurnChanges,

  injectionOf,
  normalizeFindings,
  normalizeRuleSelection,
  sessionEvents,
  steerHint,
  verdictOf,
} from './core.js'
import { createReviewer, turnScope, message } from './review-runtime.js'
import { createGitTurn, mergeChanges } from './git-turn.js'
import { falsify } from './falsify.js'
import { createSyntax } from './syntax.js'
import { createEdgeSearch } from './edges.js'
import { createCSharpContext, CSHARP_DEFAULTS } from './csharp-context.js'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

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
  /** Git diff context lines; dropped first when the change budget is tight. */
  contextLines: 3,
  /** Findings kept per audit. */
  maxFindings: 5,
  /** Tools whose calls carry a diff. */
  mutationTools: DEFAULT_MUTATION_TOOLS,
  /** Steer the main agent to fix on blocker/major; false keeps it inject-only. */
  steer: true,
  maxFixRounds: 1,
  /** Refute findings that contradict their own evidence (downgrade, never drop). */
  falsify: true,
  /** Enabled audit dimensions; omitted means every built-in dimension. */
  rules: ALL_RULE_IDS,
  /** Legacy alias: false excludes style only when rules is omitted. */
  style: true,
  /** C# Roslyn context sidecar. Missing/broken analyzer still fails open. */
  csharp: CSHARP_DEFAULTS,
}

/**
 * @param {object} ctx
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  const csharpConfig = config.csharp !== null && typeof config.csharp === 'object' && !Array.isArray(config.csharp)
    ? config.csharp
    : {}
  const cfg = {
    ...DEFAULTS,
    ...config,
    rules: normalizeRuleSelection(config.rules, config.rules === undefined ? config.style : undefined),
    csharp: { ...CSHARP_DEFAULTS, ...csharpConfig },
  }
  const turnBudget = createTurnBudget()
  const sessions = new WeakMap()
  const indirectWriters = new Set(['pwsh', 'bash', 'shell', 'apply_patch'])
  const maxFixes = Number.isSafeInteger(cfg.maxFixRounds) && cfg.maxFixRounds >= 0
    ? Math.min(cfg.maxFixRounds, 3) : DEFAULTS.maxFixRounds
  const logger = ctx.logger

  const review = createReviewer(ctx, 'dsh-symbol-gate', cfg.timeoutMs)
  const csharp = createCSharpContext(cfg.csharp, { trace })
  ctx.on('dispose', () => csharp.dispose())

  function deliver(agent, text, repair) {
    agent.inject(noticeMessage(text))
    if (repair) agent.steer(noticeMessage(steerHint()))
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
      const session = agent.session
      if (turnBudget.used(session, turnId)) return
      let state = sessions.get(session)
      if (!state) {
        state = { seen: new Set(), turnId, fixes: 0 }
        sessions.set(session, state)
      }
      if (state.turnId !== turnId) {
        state.turnId = turnId
        state.fixes = 0
      }
      const extracted = extractTurnChanges(events, { ...cfg, confirmed: true }).changes
      if (!extracted.length && !root.current.some(e => e?.type === 'tool/call' && indirectWriters.has(e.data?.name))) return
      const gitChanges = await gitTurn.changes(agent, turnId, signal)
      if (signal?.aborted || state.turnId !== turnId || turnBudget.used(session, turnId)) return
      // Git is authoritative only for paths it can see; everything else — ignored
      // files, paths outside the repository, a collection that failed — survives
      // through the tool payload instead of being skipped as "no net change".
      const changes = mergeChanges(gitChanges, extracted).filter(c => c.added || c.removed)
      if (changes.length === 0) {
        const names = events
          .filter((event) => event?.type === 'tool/call')
          .map((event) => event.data?.name)
          .slice(-8)
        trace(`no changes (git=${gitChanges === null ? gitTurn.reason?.() ?? 'unavailable' : gitChanges.changes.length}, tool=${extracted.length}); recent tools=${JSON.stringify(names)}`)
        return
      }
      trace(`audit input git=${gitChanges === null ? 'n/a' : gitChanges.changes.length} tool=${changes.length - (gitChanges?.changes.length ?? 0)}`)
      // Sort files, not successive edits within a file. Never retain source in the cache.
      const cwd = gitChanges?.cwd ?? ctx.get('workingDirectory')?.get?.(session) ?? session.header.cwd ?? '.'
      // Include the numbered view (rows) so changed context or line positions
      // are a different audit input, not a cache hit. Only the digest is kept.
      const keyRows = changes.map(c => [resolve(cwd, c.file), c.removed, c.added, c.fullHash, c.hunks, c.rows])
      keyRows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      const key = createHash('sha256').update(JSON.stringify(keyRows)).digest('hex')
      if (state.seen.has(key)) return
      turnBudget.mark(session, turnId)
      const userText = root.userText
      let csharpContext = null
      try {
        csharpContext = await csharp.analyze(changes, { cwd, signal })
      } catch (error) {
        trace(`csharp: context threw: ${String(error)}`)
      }
      if (signal?.aborted || state.turnId !== turnId) return
      const prompt = auditPrompt(
        { userText, changes, csharpContext: csharpContext?.text ?? null },
        { rules: cfg.rules },
      )
      const structured = await review(agent, prompt + '\n只输出 JSON 对象：{"findings":[{"rule":"effect","severity":"major","file":"...","line":1,"symbol":"...","why":"...","fix":"...","evidence":"..."}]}；无发现时返回 {"findings":[]}。', signal)
      if (signal?.aborted || state.turnId !== turnId || !Array.isArray(structured?.findings)) return
      const kept = normalizeFindings(structured, cfg.maxFindings, { rules: cfg.rules })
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
      const evidence = kept.filter((finding) => typeof finding.evidence === 'string' && finding.evidence.trim() !== '').length
      trace(`audit result findings=${kept.length} blocker=${verified.filter((f) => f.severity === 'blocker').length} major=${verified.filter((f) => f.severity === 'major').length} refuted=${refuted} evidence=${evidence}/${kept.length} verdict=${verdict ? 'inject' : 'none'}`)
      state.seen.add(key)
      if (state.seen.size > 128) state.seen.delete(state.seen.values().next().value)
      if (!verdict) {
        if (refuted > 0) logger?.info?.(`dsh-symbol-gate: ${refuted} finding(s) refuted by their own evidence`)
        return
      }
      logger?.info?.(`dsh-symbol-gate: ${verified.length} finding(s) sent back`)
      const repair = cfg.steer === true && typeof agent.steer === 'function' && state.fixes < maxFixes
      if (repair) state.fixes++
      deliver(agent, injectionOf(verified, repair), repair)
      if (repair && state.fixes < maxFixes) turnBudget.reopen(session, turnId)
    } catch (error) {
      logger?.warn?.(`dsh-symbol-gate: gate skipped: ${String(error)}`)
    }
  })

  logger?.info?.('dsh-symbol-gate: installed (turn-stopping, read-only auditor)')
  trace('applied')
}
