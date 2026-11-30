/**
 * dsh-symbol-gate — tier 0.5: syntactic reference counting.
 *
 * The evidence-only tier counts identifiers with a regular expression, so a
 * symbol mentioned in a comment or a string looks like a use. This tier parses
 * the same snippet with tree-sitter and counts identifier *leaves*, which is the
 * smallest honest upgrade: it can still only speak about one file (no scope
 * resolution, no cross-file references), so its claims are not expanded -- only
 * made less wrong.
 *
 * Everything is optional by construction. The packages are optionalDependencies;
 * a missing grammar, an unsupported extension, a parse failure or a parser that
 * has not finished initialising all yield `null`, which the falsifier reads as
 * "abstain". A tier that cannot see must never refute.
 *
 * @module dsh-symbol-gate/syntax
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Extension → tree-sitter grammar name; anything unlisted abstains. */
const GRAMMARS = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'c_sharp',
  php: 'php', swift: 'swift', kt: 'kotlin', kts: 'kotlin', lua: 'lua',
  sh: 'bash', bash: 'bash', css: 'css', html: 'html', json: 'json',
}

const require = createRequire(import.meta.url)

/** Resolve the runtime and a grammar wasm, or null when the tier cannot exist. */
function wasmPaths(grammar) {
  try {
    // 0.20 ships tree-sitter.wasm; 0.25+ ships web-tree-sitter.wasm.
    let runtime = null
    for (const name of ['web-tree-sitter', 'tree-sitter']) {
      try {
        runtime = require.resolve(`web-tree-sitter/${name}.wasm`)
        break
      } catch { /* try the other name */ }
    }
    if (runtime === null) return null
    const root = dirname(require.resolve('tree-sitter-wasms/package.json'))
    const file = join(root, 'out', `tree-sitter-${grammar}.wasm`)
    return existsSync(file) ? { runtime, file } : null
  } catch {
    return null
  }
}

/**
 * Build the tier lazily. `ready` settles either way; `count` stays synchronous
 * and returns null until (or unless) a grammar is loaded.
 */
export function createSyntax(warmExtensions = ['ts', 'js']) {
  const parsers = new Map()
  let Parser = null
  let Language = null
  let initError = null

  const ready = (async () => {
    try {
      const module = await import('web-tree-sitter')
      // 0.20 exports the Parser class as default and hangs Language off it after
      // init(); 0.25+ uses named exports. Support both instead of pinning a shape.
      Parser = module.default ?? module.Parser
      await Parser.init()
      Language = Parser.Language ?? module.Language
      if (Language === undefined) throw new Error('web-tree-sitter exposes no Language loader')
      for (const extension of warmExtensions) await parserFor(GRAMMARS[String(extension).toLowerCase()])
    } catch (error) {
      initError = error
    }
  })()

  async function parserFor(grammar) {
    if (parsers.has(grammar)) return parsers.get(grammar)
    const paths = wasmPaths(grammar)
    if (paths === null) { parsers.set(grammar, null); return null }
    try {
      const language = await Language.load(paths.file)
      const parser = new Parser()
      parser.setLanguage(language)
      parsers.set(grammar, parser)
      return parser
    } catch {
      parsers.set(grammar, null)
      return null
    }
  }

  /**
   * Count identifier leaves exactly equal to `symbol`.
   * @returns {number | null} null = cannot judge (abstain)
   */
  function count(text, symbol, extension) {
    if (initError !== null || Parser === null) return null
    if (typeof text !== 'string' || text.length === 0) return null
    if (typeof symbol !== 'string' || symbol.length === 0) return null
    const grammar = GRAMMARS[String(extension ?? '').toLowerCase()]
    if (grammar === undefined) return null
    const parser = parsers.get(grammar)
    if (parser === undefined || parser === null) return null // not warm yet → abstain
    let tree
    try {
      tree = parser.parse(text)
    } catch {
      return null
    }
    if (tree === null) return null
    let seen = 0
    // A string literal's fragment leaf carries the same text as the symbol, and a
    // template's substitution is real code. Skipping whole string/comment
    // subtrees therefore *undercounts* — which abstains instead of over-refuting.
    const opaque = /string|comment|char_literal|heredoc/i
    const walk = (node, inside) => {
      const hidden = inside || opaque.test(node.type)
      if (node.childCount === 0) {
        if (!hidden && node.text === symbol) seen += 1
        return
      }
      for (let i = 0; i < node.childCount; i += 1) walk(node.child(i), hidden)
    }
    try {
      walk(tree.rootNode, false)
    } catch {
      return null
    } finally {
      tree.delete?.()
    }
    return seen
  }

  /**
   * Falsifier provider (see falsify.js): refute an "unused" claim only when the
   * snippet it was given actually uses the symbol. `false` means "I judged it
   * and there is nothing to refute", which stops the regex tier from re-deciding
   * with a count that cannot tell code from comments.
   */
  function refute(finding, change) {
    if (finding?.rule !== 'binding') return null
    if (!/未使用|未被使用|没有被使用|unused/i.test(String(finding.why ?? ''))) return null
    const symbol = typeof finding.symbol === 'string' ? finding.symbol : ''
    if (symbol.length === 0 || change === undefined) return null
    const extension = String(finding.file ?? '').split('.').pop()
    const seen = count(change.added, symbol, extension)
    if (seen === null) return null // cannot judge → the evidence tier answers this one
    if (seen < 2) return false // judged: only the declaration, nothing to refute
    return `语法树显示 ${symbol} 在本轮改动里被使用 ${seen} 次`
  }

  /** Warm the grammars an audit is about to need, without blocking the turn. */
  function warm(files) {
    ready.then(() => {
      for (const file of files) {
        const grammar = GRAMMARS[String(file).split('.').pop()?.toLowerCase() ?? '']
        if (grammar !== undefined) parserFor(grammar).catch(() => {})
      }
    }).catch(() => {})
  }

  return { ready, count, refute, warm, enabled: () => Parser !== null }
}
