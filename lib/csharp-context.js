/**
 * C# Roslyn context sidecar client.
 *
 * The sidecar is a long-lived JSON-lines process. It is started on the first
 * audit that contains C# changes, kept warm while the plugin lives, and always
 * fails open: a missing build, a crash, a bad response or a timeout returns
 * null and the audit proceeds with the diff alone.
 *
 * Only C# is handled. F# is intentionally not claimed here: Roslyn does not
 * parse it and the plugin has no F# semantic analyzer.
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatCSharpContext } from './csharp-format.js'

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const ANALYZER_CANDIDATES = [
  'tools/CSharpContext/dist/CSharpContext.dll',
  'tools/CSharpContext/dist/CSharpContext.exe',
  'tools/CSharpContext/bin/Release/net10.0/CSharpContext.dll',
  'tools/CSharpContext/bin/Release/net10.0/CSharpContext.exe',
  'tools/CSharpContext/bin/Release/net10.0/publish/CSharpContext.dll',
  'tools/CSharpContext/bin/Release/net10.0/publish/CSharpContext.exe',
  'tools/CSharpContext/bin/Debug/net10.0/CSharpContext.dll',
]

export const CSHARP_DEFAULTS = Object.freeze({
  /** Analyze C# changes at all. A missing/broken analyzer still fails open. */
  enabled: true,
  /** Explicit CSharpContext.dll/.exe; otherwise auto-detect from the plugin root. */
  analyzerPath: '',
  /** Dotnet host used for a .dll analyzer; defaults to `dotnet` on PATH. */
  dotnetPath: '',
  /** Per-analysis budget, including a cold project load. */
  timeoutMs: 25_000,
  /** Maximum characters the rendered C# block may add to the audit prompt. */
  maxContextChars: 24_000,
  /** Maximum C# files sent per audit; the rest are reported as skipped. */
  maxFiles: 8,
  maxSourceChars: 16_000,
  maxDiagnostics: 20,
  maxSymbols: 30,
  maxReferences: 40,
  includeReferences: false,
  cacheTtlMs: 60_000,
  maxProjects: 4,
})

function clampInt(value, fallback, min, max) {
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function clampCount(value, fallback, max) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(max, value) : fallback
}

function normalizeSettings(config) {
  const input = config !== null && typeof config === 'object' ? config : {}
  return {
    enabled: input.enabled !== false,
    analyzerPath: typeof input.analyzerPath === 'string' ? input.analyzerPath.trim() : '',
    dotnetPath: typeof input.dotnetPath === 'string' ? input.dotnetPath.trim() : '',
    timeoutMs: clampInt(input.timeoutMs, CSHARP_DEFAULTS.timeoutMs, 100, 120_000),
    maxContextChars: clampInt(input.maxContextChars, CSHARP_DEFAULTS.maxContextChars, 4_000, 200_000),
    maxFiles: clampInt(input.maxFiles, CSHARP_DEFAULTS.maxFiles, 1, 32),
    maxSourceChars: clampInt(input.maxSourceChars, CSHARP_DEFAULTS.maxSourceChars, 500, 200_000),
    maxDiagnostics: clampCount(input.maxDiagnostics, CSHARP_DEFAULTS.maxDiagnostics, 200),
    maxSymbols: clampCount(input.maxSymbols, CSHARP_DEFAULTS.maxSymbols, 100),
    maxReferences: clampCount(input.maxReferences, CSHARP_DEFAULTS.maxReferences, 500),
    includeReferences: input.includeReferences === true,
    cacheTtlMs: clampInt(input.cacheTtlMs, CSHARP_DEFAULTS.cacheTtlMs, 0, 3_600_000),
    maxProjects: clampInt(input.maxProjects, CSHARP_DEFAULTS.maxProjects, 1, 16),
  }
}

function csharpChange(change) {
  return change !== null && typeof change === 'object' &&
    (change.language === 'csharp' || /\.cs$/i.test(String(change.file ?? '')))
}

function hunkNewStart(text) {
  const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(String(text ?? ''))
  return match === null ? null : Number(match[1])
}

/**
 * Turn numbered diff rows into new-file line ranges.
 *
 * `changed` are added lines; `context` are all new-side rows and is used to
 * find the enclosing member/type; `deleteAnchors` are the new-file lines around
 * pure deletions, so deleting a member still points the analyzer at its body.
 */
export function rangesOfRows(rows) {
  const changed = []
  const context = []
  const anchors = []
  let pendingDeletion = false
  let lastNewLine = null
  let hunkStart = null

  const flushDeletion = () => {
    if (!pendingDeletion) return
    const anchor = lastNewLine !== null ? lastNewLine + 1 : hunkStart !== null ? hunkStart + 1 : null
    if (Number.isSafeInteger(anchor) && anchor > 0) anchors.push({ start: anchor, end: anchor })
    pendingDeletion = false
  }

  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== 'object') continue
    if (row.kind === 'hunk') {
      flushDeletion()
      hunkStart = hunkNewStart(row.text)
      lastNewLine = null
      continue
    }
    if (row.kind === 'del') {
      pendingDeletion = true
      continue
    }
    if (row.kind !== 'add' && row.kind !== 'ctx') continue

    const line = Number(row.line)
    if (!Number.isInteger(line) || line <= 0) continue
    if (pendingDeletion) {
      anchors.push({ start: line, end: line })
      pendingDeletion = false
    }
    context.push({ start: line, end: line })
    if (row.kind === 'add') changed.push({ start: line, end: line })
    lastNewLine = line
  }

  flushDeletion()
  return {
    changed: mergeLineRanges(changed),
    context: mergeLineRanges(context),
    anchors: mergeLineRanges(anchors),
  }
}

export function mergeLineRanges(ranges) {
  const sorted = (Array.isArray(ranges) ? ranges : [])
    .filter(range => range !== null && typeof range === 'object')
    .map(range => ({ start: Number(range.start), end: Number(range.end) }))
    .filter(range => Number.isInteger(range.start) && Number.isInteger(range.end) && range.start > 0 && range.end >= range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const merged = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last === undefined || range.start > last.end + 1) {
      merged.push(range)
    } else if (range.end > last.end) {
      last.end = range.end
    }
  }
  return merged
}

function hasRanges(ranges) {
  return ranges.changed.length > 0 || ranges.context.length > 0 || ranges.anchors.length > 0
}

/**
 * Tool fallback diffs (`edit`, and sometimes a truncated write) often have no
 * line numbers. Locate the added text only when it occurs exactly once in the
 * current file; ambiguity is safer to skip than to point at the wrong member.
 */
function inferRanges(change, cwd, readFile) {
  if (typeof change.added !== 'string' || change.added.length === 0) return null
  let text
  try {
    text = readFile(resolve(cwd, change.file), 'utf8')
  } catch {
    return null
  }
  const haystack = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const needle = change.added.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '')
  if (needle.length < 8) return null
  const first = haystack.indexOf(needle)
  if (first < 0 || haystack.indexOf(needle, first + 1) >= 0) return null
  const startLine = haystack.slice(0, first).split('\n').length
  const endLine = startLine + needle.split('\n').length - 1
  const range = { start: startLine, end: endLine }
  return { changed: [range], context: [range], anchors: [] }
}

function resolveAnalyzer(settings, root, exists) {
  if (settings.analyzerPath) {
    return isAbsolute(settings.analyzerPath) ? settings.analyzerPath : resolve(root, settings.analyzerPath)
  }
  for (const candidate of ANALYZER_CANDIDATES) {
    const path = resolve(root, candidate)
    if (exists(path)) return path
  }
  return null
}

/**
 * @param {object} [config] csharp config (see CSHARP_DEFAULTS)
 * @param {{trace?: Function, spawnImpl?: Function, existsSync?: Function, readFileSync?: Function, pluginRoot?: string}} [options]
 */
export function createCSharpContext(config = {}, options = {}) {
  const settings = normalizeSettings(config)
  const root = options.pluginRoot ?? PLUGIN_ROOT
  const trace = typeof options.trace === 'function' ? options.trace : () => {}
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn
  const exists = typeof options.existsSync === 'function' ? options.existsSync : existsSync
  const readFile = typeof options.readFileSync === 'function' ? options.readFileSync : readFileSync

  let child = null
  let reader = null
  let pending = null
  let nextId = 1
  let queue = Promise.resolve()
  let stderrTail = ''
  let disposed = false
  let exitHooked = false

  const onHostExit = () => {
    const proc = child
    child = null
    if (proc) {
      try { proc.kill() } catch { /* host is exiting */ }
    }
  }

  function settle(error) {
    const current = pending
    if (!current) return
    pending = null
    clearTimeout(current.timer)
    current.signal?.removeEventListener('abort', current.onAbort)
    current.reject(error)
  }

  function discard(error) {
    const proc = child
    child = null
    if (reader) {
      try { reader.close() } catch { /* already closed */ }
      reader = null
    }
    settle(error)
    if (proc) {
      try { proc.stdin?.end?.() } catch { /* process may already be gone */ }
      try { proc.kill() } catch { /* process may already be gone */ }
    }
  }

  function handleLine(line) {
    const current = pending
    if (!current) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!message || message.id !== current.id) return
    pending = null
    clearTimeout(current.timer)
    current.signal?.removeEventListener('abort', current.onAbort)
    current.resolve(message)
  }

  function ensureChild() {
    if (child) return child
    if (disposed) throw new Error('C# context analyzer has been disposed')
    const analyzerPath = resolveAnalyzer(settings, root, exists)
    if (!analyzerPath) {
      throw new Error('C# analyzer not found; run npm run build:csharp (or configure csharp.analyzerPath)')
    }
    const isDll = analyzerPath.toLowerCase().endsWith('.dll')
    const command = isDll ? settings.dotnetPath || 'dotnet' : analyzerPath
    const args = isDll ? [analyzerPath, '--stdio'] : ['--stdio']
    const proc = spawnImpl(command, args, {
      cwd: root,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' },
    })
    if (!proc || typeof proc.on !== 'function') throw new Error('C# analyzer could not be spawned')
    child = proc
    stderrTail = ''
    if (!exitHooked) {
      process.once('exit', onHostExit)
      exitHooked = true
    }

    try {
      proc.stderr?.setEncoding?.('utf8')
      proc.stderr?.on?.('data', chunk => {
        if (child === proc) stderrTail = (stderrTail + String(chunk)).slice(-4000)
      })
      if (!proc.stdout) throw new Error('C# analyzer has no stdout pipe')
      const lineReader = createInterface({ input: proc.stdout, crlfDelay: Infinity })
      reader = lineReader
      lineReader.on('line', line => {
        if (child !== proc) return
        handleLine(line)
      })

      const gone = error => {
        if (child !== proc) return
        child = null
        if (reader === lineReader) {
          try { lineReader.close() } catch { /* already closed */ }
          reader = null
        }
        settle(error)
      }
      proc.on('error', error => {
        gone(new Error(`C# analyzer process error: ${error?.message ?? error}`))
      })
      proc.on('exit', (code, signal) => {
        const tail = stderrTail.trim()
        gone(new Error(`C# analyzer exited (${code ?? signal ?? 'unknown'})${tail ? `: ${tail.slice(-600)}` : ''}`))
      })
    } catch (error) {
      if (child === proc) child = null
      try { proc.kill() } catch { /* not started */ }
      throw error
    }
    trace(`csharp: started ${analyzerPath}`)
    return proc
  }

  async function execute(payload, signal) {
    if (disposed) throw new Error('C# context analyzer has been disposed')
    if (signal?.aborted) throw new Error('C# context analysis aborted')
    const proc = ensureChild()
    const id = nextId
    nextId += 1
    const line = `${JSON.stringify({ ...payload, id })}\n`
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        discard(new Error(`C# analyzer timed out after ${settings.timeoutMs}ms`))
      }, settings.timeoutMs)
      const onAbort = () => discard(new Error('C# context analysis aborted'))
      const entry = { id, resolve, reject, timer, signal, onAbort }
      pending = entry
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        proc.stdin.write(line, error => {
          if (error && child === proc) {
            discard(new Error(`C# analyzer write failed: ${error.message ?? error}`))
          }
        })
      } catch (error) {
        discard(new Error(`C# analyzer write failed: ${error?.message ?? error}`))
      }
    })
  }

  function request(payload, signal) {
    const task = queue.then(() => execute(payload, signal))
    queue = task.then(() => undefined, () => undefined)
    return task
  }

  async function analyze(changes, analysisOptions = {}) {
    if (!settings.enabled || disposed) return null
    const signal = analysisOptions.signal
    if (signal?.aborted) return null
    const baseCwd = resolve(String(analysisOptions.cwd ?? process.cwd()))
    const candidates = []
    const inferred = new Set()

    for (const change of Array.isArray(changes) ? changes : []) {
      if (!csharpChange(change) || typeof change.file !== 'string' || change.file.length === 0) continue
      let ranges = rangesOfRows(change.rows)
      let wasInferred = false
      if (!hasRanges(ranges)) {
        const located = inferRanges(change, baseCwd, readFile)
        if (located !== null) {
          ranges = located
          wasInferred = true
        }
      }
      if (!hasRanges(ranges)) {
        trace(`csharp: no usable line ranges for ${change.file}`)
        continue
      }
      const path = resolve(baseCwd, change.file)
      if (wasInferred) inferred.add(path)
      candidates.push({ path, ranges })
    }

    if (candidates.length === 0) return null
    const selected = candidates.slice(0, settings.maxFiles)
    const skippedFiles = candidates.length - selected.length
    if (skippedFiles > 0) trace(`csharp: maxFiles skipped ${skippedFiles} file(s)`)

    const payload = {
      root: baseCwd,
      files: selected.map(item => ({
        path: item.path,
        changedRanges: item.ranges.changed,
        contextRanges: item.ranges.context,
        deleteAnchors: item.ranges.anchors,
      })),
      options: {
        maxSourceChars: settings.maxSourceChars,
        maxDiagnostics: settings.maxDiagnostics,
        maxSymbols: settings.maxSymbols,
        maxReferences: settings.maxReferences,
        includeReferences: settings.includeReferences,
        cacheTtlMs: settings.cacheTtlMs,
        maxProjects: settings.maxProjects,
      },
    }

    let response
    try {
      response = await request(payload, signal)
    } catch (error) {
      if (!signal?.aborted) trace(`csharp: unavailable: ${error?.message ?? error}`)
      return null
    }
    if (signal?.aborted) return null
    if (!response || response.ok !== true) {
      trace(`csharp: request failed: ${response?.error ?? 'no response'}`)
      return null
    }

    const text = formatCSharpContext(response, {
      maxChars: settings.maxContextChars,
      cwd: baseCwd,
      skippedFiles,
      inferredPaths: inferred,
    })
    if (!text) return null
    const files = Array.isArray(response.files) ? response.files.length : 0
    trace(`csharp: context files=${files} chars=${text.length} ms=${response.elapsedMs ?? '?'} skipped=${skippedFiles}`)
    return { text, files, chars: text.length, skippedFiles, elapsedMs: response.elapsedMs }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (exitHooked) {
      process.off('exit', onHostExit)
      exitHooked = false
    }
    const proc = child
    child = null
    if (reader) {
      try { reader.close() } catch { /* already closed */ }
      reader = null
    }
    settle(new Error('C# context analyzer has been disposed'))
    if (proc) {
      try { proc.stdin?.end?.() } catch { /* already closed */ }
      try { proc.kill() } catch { /* already gone */ }
    }
  }

  return { analyze, dispose, settings }
}
