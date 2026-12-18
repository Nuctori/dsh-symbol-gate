/**
 * dsh-symbol-gate — the evidence contract.
 *
 * The judge is shown a line-numbered view of one turn's change and must quote
 * the changed line that supports each finding. This module owns that view and
 * the rule that turns a quote into a location: a matched quote re-anchors
 * `line` to the row the judge actually quoted.
 *
 * Missing evidence means "cannot verify" and abstains. Evidence that is present
 * but cannot be found in the changed (+) / removed (-) rows contradicts the
 * evidence the judge was handed, which is the one case the falsifier may
 * downgrade. Context rows are visible to the judge but are not changed lines, so
 * quoting one is not evidence for a finding about this turn.
 *
 * @module dsh-symbol-gate/evidence
 */

/** The prefix the prompt puts before a rendered row, e.g. `+12 | const x = 1`. */
const VIEW_PREFIX = /^[+\- ]\s*(?:\d+)?\s*\|\s?/
const HORIZONTAL = /[ \t]+/g

function normalizeLine(value) {
  return String(value ?? '')
    .replace(/\r$/, '')
    .replace(/^\s+/, '')
    .replace(/\s+$/, '')
    .replace(HORIZONTAL, ' ')
}

function normalizedLines(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map(normalizeLine)
  while (lines.length > 0 && lines[0] === '') lines.shift()
  while (lines.length > 0 && lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Canonical row view shared by the prompt and the host check.
 *
 * Git changes already carry rows. Tool-only changes are synthesized here so the
 * same reader works for legacy callers and for the tests. A `write` is a whole
 * file, so its added rows really do start at line 1; an `edit` has no file
 * position in its payload and must not invent one.
 *
 * @param {object} change
 * @returns {Array<{kind: 'hunk'|'add'|'del'|'ctx', line?: number|null, text: string}>}
 */
export function rowsOf(change) {
  if (Array.isArray(change?.rows) && change.rows.length > 0) return change.rows
  if (change === null || change === undefined) return []
  const added = typeof change.added === 'string' ? change.added : ''
  const removed = typeof change.removed === 'string' ? change.removed : null
  const rows = []
  if (removed !== null && removed.length > 0) {
    for (const text of removed.split(/\r?\n/)) rows.push({ kind: 'del', line: null, text })
  }
  if (added.length > 0) {
    const lines = added.split(/\r?\n/)
    const numbered = change.tool === 'write'
    for (const [index, text] of lines.entries()) {
      rows.push({ kind: 'add', line: numbered ? index + 1 : null, text })
    }
  }
  return rows
}

/**
 * The quote itself first; if it looks like it was copied straight from the
 * rendered view, also try without the `+12 |` prefix. The code is never changed
 * by this tolerance — only the prefix the prompt added.
 */
function variantsOf(evidence) {
  const raw = normalizedLines(evidence)
  if (raw.length === 0) return []
  const stripped = raw.map((line) => line.replace(VIEW_PREFIX, '').replace(HORIZONTAL, ' '))
  const hasPrefix = stripped.some((line, index) => line !== raw[index])
  const variants = [raw]
  if (hasPrefix) {
    const clean = normalizedLines(stripped.join('\n'))
    if (clean.length > 0) variants.push(clean)
  }
  return variants
}

/** Does a contiguous block of changed rows start at `index`? */
function startsAt(rows, index, lines) {
  const kind = rows[index]?.kind
  if (kind !== 'add' && kind !== 'del') return false
  for (let offset = 0; offset < lines.length; offset += 1) {
    const row = rows[index + offset]
    if (row === undefined || row.kind !== kind) return false
    if (!normalizeLine(row.text).includes(lines[offset])) return false
  }
  return true
}

function locate(rows, lines, claimedLine) {
  const matches = []
  for (let index = 0; index < rows.length; index += 1) {
    if (!startsAt(rows, index, lines)) continue
    const line = Number.isFinite(rows[index].line) && rows[index].line > 0 ? rows[index].line : null
    matches.push({ index, line })
  }
  if (matches.length === 0) return null
  if (Number.isFinite(claimedLine) && claimedLine > 0) {
    const exact = matches.find((match) => match.line === claimedLine)
    if (exact !== undefined) return exact
  }
  return matches.find((match) => match.line !== null) ?? matches[0]
}

/**
 * Verify the judge's quote against the same rows it was shown.
 *
 * - `absent`: no quote, or no change to compare against → abstain.
 * - `missing`: a quote was given but no changed row carries it → contradiction.
 * - `match`: found; `line` and `evidence` are canonical host facts.
 *
 * @param {object} finding
 * @param {object|undefined} change
 * @returns {{state: 'absent'} | {state: 'missing'} | {state: 'match', line: number|null, evidence: string}}
 */
export function checkEvidence(finding, change) {
  const quote = typeof finding?.evidence === 'string' ? finding.evidence : ''
  if (quote.trim().length === 0) return { state: 'absent' }
  if (change === null || change === undefined) return { state: 'absent' }
  const rows = rowsOf(change)
  if (rows.length === 0) return { state: 'absent' }
  for (const lines of variantsOf(quote)) {
    const found = locate(rows, lines, finding?.line)
    if (found === null) continue
    const matched = rows.slice(found.index, found.index + lines.length)
    return {
      state: 'match',
      line: found.line,
      evidence: matched.map((row) => row.text).join('\n'),
    }
  }
  return { state: 'missing' }
}
