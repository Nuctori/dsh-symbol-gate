/**
 * dsh-symbol-gate — tier 0.7: cross-file evidence by searching import *edges*.
 *
 * Refuting "this binding is unused" needs one use, and a use is an existence
 * claim -- existence needs no completeness. So the cross-file question does not
 * need a graph, a compiler or a language server: the turn's Git snapshot is
 * already in memory, and searching it is enough.
 *
 * What must stay strict is *identity*, not completeness: a same-named binding in
 * another file is not evidence. So the search looks for an import edge -- the
 * module specifier and the symbol on the same import line --
 * `import { fd } from './worker'`, `require('./worker').fd`,
 * `from pkg.worker import fd`. A hit is an identity-bearing use; a miss is not
 * proof of absence, so it abstains instead of refuting.
 *
 * @module dsh-symbol-gate/edges
 */

const UNUSED = /未使用|未被使用|没有被使用|unused/i

/** Lines that pull a symbol out of another module, in any of the usual syntaxes. */
const EDGES = [
  /^\s*(?:import|export)\b[^\n]*\bfrom\s*['"]([^'"]+)['"]/, // ES modules
  /require\s*\(\s*['"]([^'"]+)['"]\s*\)/, // CommonJS
  /^\s*from\s+([\w.]+)\s+import\b/, // Python
]

const EXTENSION = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|c[cs]?|cpp|hpp|php|swift|kt|kts|lua)$/i

/** Module specifier of an import-ish line, or null when the line is not an edge. */
export function specifierOf(line) {
  for (const pattern of EDGES) {
    const match = pattern.exec(line)
    if (match !== null) return match[1]
  }
  return null
}

/** Normalise a specifier and a path to the same shape before comparing tails. */
export function moduleKey(value) {
  return String(value)
    .replace(EXTENSION, '')
    .replaceAll('\\', '/')
    .replace(/^\.+\//, '')
    .replaceAll('.', '/')
    .replace(/\/+/g, '/')
    .replace(/^\//, '')
}

/** Does this specifier point at `file`? Tail comparison, not a resolver. */
export function pointsAt(specifier, file) {
  const spec = moduleKey(specifier)
  const target = moduleKey(file)
  if (spec.length === 0 || target.length === 0) return false
  return spec === target || target.endsWith(`/${spec}`) || spec.endsWith(`/${target}`)
}

function tokenIn(line, symbol) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(line)
}

/** Decode a snapshot entry, or null for binary/undecodable content. */
function textOf(buffer) {
  if (!(buffer instanceof Uint8Array)) return null
  if (buffer.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return null
  }
}

/**
 * Build the tier for one turn.
 * @param {Map<string, Uint8Array> | undefined} files snapshot of the working tree
 */
export function createEdgeSearch(files) {
  const available = files instanceof Map && files.size > 0
  return {
    /**
     * @returns {string | null} refutation reason, or null when it abstains
     */
    refute(finding, change) {
      if (!available) return null
      if (finding?.rule !== 'binding' || !UNUSED.test(String(finding.why ?? ''))) return null
      const symbol = typeof finding.symbol === 'string' ? finding.symbol : ''
      const file = typeof finding.file === 'string' ? finding.file : ''
      if (symbol.length === 0 || file.length === 0 || change === undefined) return null
      for (const [name, buffer] of files) {
        if (name === file) continue
        const text = textOf(buffer)
        if (text === null) continue
        const lines = text.split(/\r?\n/)
        for (let index = 0; index < lines.length; index += 1) {
          const specifier = specifierOf(lines[index])
          if (specifier === null) continue
          if (!pointsAt(specifier, file)) continue
          if (!tokenIn(lines[index], symbol)) continue
          return `别处从同一模块导入了 ${symbol}：${name}:${index + 1}（${specifier}）`
        }
      }
      return null // absence is not proof → abstain, let lower tiers decide
    },
  }
}
