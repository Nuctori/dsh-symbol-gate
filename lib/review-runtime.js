import { randomUUID } from 'node:crypto'
export const message = (kind, text) => ({ role: 'user', id: randomUUID(), source: { kind }, content: [{ type: 'text', text }] })

export function rootTurn(ctx, agent, events, turn) {
  const header = agent.session?.header
  if (!header || header.origin === 'subagent' || (header.delegationDepth ?? 0) !== 0 || (agent.options?.subagentDepth ?? 0) !== 0) return null
  const subagents = ctx.get('subagents')
  if (typeof subagents?.rootOf === 'function' ? subagents.rootOf(agent) !== agent : header.delegationDepth !== 0) return null
  const start = events.findLastIndex(e => e?.type === 'turn/start')
  if (start < 0 || !Number.isSafeInteger(turn) || events[start].data?.turn !== turn) return null
  const current = events.slice(start + 1)
  if (current.some(e => e?.type === 'turn/end')) return null
  const human = current.findLast(e => e?.type === 'user/message' && (e.data?.message ?? e.data)?.source?.kind === 'user')
  const data = human?.data?.message ?? human?.data
  const userText = data?.role === 'user' && Array.isArray(data.content)
    ? data.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim() : ''
  return userText ? { userText, current, id: events[start].seq ?? turn } : null
}

export function createReviewer(ctx, kind, timeoutMs) {
  const active = new WeakSet()
  const budget = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 45_000) : 15_000
  return async (agent, prompt, parent) => {
    const owner = agent.session
    if (parent?.aborted || active.has(owner)) return null
    const llm = ctx.get('llm'), route = agent.model?.current?.()
    if (typeof llm?.stream !== 'function' || !route?.provider || !route?.model) return null
    const controller = new AbortController(), signal = controller.signal
    const cancel = () => controller.abort()
    parent?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, budget)
    let resolveAbort, iterator, closed = false
    const deadline = new Promise(resolve => { resolveAbort = () => resolve(null); signal.addEventListener('abort', resolveAbort, { once: true }) })
    const close = () => {
      if (!iterator || closed) return
      closed = true
      return iterator.return?.()
    }
    active.add(owner)
    const task = (async () => {
      try {
        const stream = await llm.stream({ provider: route.provider, model: route.model, maxTokens: 1800,
          messages: [message(kind, prompt)], tools: [], signal })
        iterator = stream[Symbol.asyncIterator]()
        const blocks = new Map()
        let length = 0
        while (!signal.aborted) {
          const { done, value: chunk } = await iterator.next()
          if (done || signal.aborted) return null
          if (chunk.type === 'tool-call-delta' || chunk.blockType === 'tool-call' || chunk.block?.type === 'tool-call') return null
          const full = chunk.type === 'block-end' && chunk.block?.type === 'text'
          const text = full ? chunk.block.text : chunk.type === 'text-delta' ? chunk.text : undefined
          if (typeof text === 'string') {
            const prior = blocks.get(chunk.index) ?? ''
            length += text.length - (full ? prior.length : 0)
            if (length > 16_000) return null
            blocks.set(chunk.index, full ? text : prior + text)
          }
          if (chunk.type === 'finish') {
            if (chunk.reason?.kind !== 'stop') return null
            const raw = [...blocks].sort(([a], [b]) => a - b).map(([, text]) => text).join('\n').trim()
            return JSON.parse(raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? raw)
          }
        }
      } catch (error) {
        if (!signal.aborted) ctx.logger?.warn?.(`${kind}: review unavailable: ${String(error)}`)
      } finally {
        try { await close() } catch { /* best-effort cleanup */ }
        active.delete(owner)
      }
      return null
    })()
    try {
      const result = await Promise.race([task, deadline])
      return signal.aborted ? null : result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', resolveAbort)
      parent?.removeEventListener('abort', cancel)
      if (signal.aborted) Promise.resolve().then(close).catch(() => {})
    }
  }
}
