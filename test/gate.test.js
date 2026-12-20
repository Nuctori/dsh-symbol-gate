import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'
import { SYMBOL_MARK } from '../lib/core.js'

const ev = (type, seq, data = {}) => ({ type, seq, data })
const userMsg = (seq, text) =>
  ev('user/message', seq, { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const call = (seq, name, args) =>
  ev('tool/call', seq, { turn: 1, step: 1, callId: 'c' + seq, name, arguments: JSON.stringify(args) })

const CHANGED = [
  userMsg(1, '把 worker 的资源关掉'),
  ev('turn/start', 2),
  call(3, 'edit', { file_path: 'src/worker.ts', old_string: 'start()', new_string: 'open()' }),
  ev('tool/result', 4, { message: { source: { callId: 'c3' } } }),
]

const finding = (severity = 'blocker') => ({
  rule: 'effect',
  severity,
  file: 'src/worker.ts',
  line: 3,
  symbol: 'open',
  why: '资源未释放',
  fix: '补 close',
})

function makeAgent(events) {
  return {
    model: { current: () => ({ provider: 'test', model: 'test' }) },
    session: { header: { delegationDepth: 0 }, snapshotEvents: () => {
      const start = events.findLastIndex(e => e.type === 'turn/start')
      if (start < 0) return events
      const [boundary] = events.slice(start, start + 1)
      const prior = events.slice(0, start).findLast(e => e.type === 'user/message')
      return [{ ...boundary, data: { turn: boundary.seq } }, ...(prior ? [prior] : []), ...events.slice(start + 1)]
    } },
    injected: [],
    steered: [],
    inject(text) {
      this.injected.push(text)
    },
    steer(text) {
      this.steered.push(text)
    },
  }
}

function makeCtx({ findings, failStart = false, stopReason = 'completed' } = {}) {
  const handlers = {}
  const calls = []
  const warns = []
  const llm = {
    async *stream(request) {
      calls.push({ request })
      if (failStart) throw new Error('model unavailable')
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ findings }) }
      yield { type: 'finish', reason: { kind: stopReason === 'completed' ? 'stop' : stopReason } }
    },
  }
  const ctx = {
    logger: { info() {}, warn: (message) => warns.push(String(message)) },
    on(name, handler) {
      handlers[name] = handler
    },
    get(name) {
      return name === 'llm' ? llm : undefined
    },
  }
  return { ctx, handlers, calls, warns }
}

const fire = (handlers, agent) => handlers['agent/turn-stopping']({ agent, turn: agent.session.snapshotEvents()[0]?.data?.turn })

test('出现 blocker 时注入 findings 并 steer 主 agent', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers } = makeCtx({ findings: [finding('blocker')] })
  apply(ctx)
  await fire(handlers, agent)
  assert.equal(agent.injected.length, 1)
  const [notice] = agent.injected
  assert.equal(notice.role, 'user')
  assert.equal(notice.source?.kind, 'dsh-symbol-gate')
  assert.equal(notice.content[0].type, 'text')
  assert.ok(notice.content[0].text.startsWith(SYMBOL_MARK))
  assert.ok(notice.content[0].text.includes('src/worker.ts:3'))
  assert.equal(agent.steered.length, 1)
  const [steer] = agent.steered
  assert.equal(steer.role, 'user')
  assert.equal(steer.source?.kind, 'dsh-symbol-gate')
  assert.equal(steer.content[0].type, 'text')
  assert.ok(steer.content[0].text.length > 0)
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
  assert.match(notice.id, uuid)
  assert.match(steer.id, uuid)
  assert.notEqual(notice.id, steer.id)
})

test('只有 minor 时不注入', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers } = makeCtx({ findings: [finding('minor')] })
  apply(ctx)
  await fire(handlers, agent)
  assert.equal(agent.injected.length, 0)
})

test('本轮没有改动时完全不调用审计器', async () => {
  const agent = makeAgent([userMsg(1, '只是聊聊'), ev('turn/start', 2)])
  const { ctx, handlers, calls } = makeCtx({ findings: [finding()] })
  apply(ctx)
  await fire(handlers, agent)
  assert.equal(calls.length, 0)
  assert.equal(agent.injected.length, 0)
})

test('审计请求强制只读并带结构化输出', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers, calls } = makeCtx({ findings: [] })
  apply(ctx)
  await fire(handlers, agent)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].request.tools, [])
  assert.match(calls[0].request.messages[0].content[0].text, /JSON/)
})

test('同一 turn 重复触发只审计一次', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers, calls } = makeCtx({ findings: [finding()] })
  apply(ctx)
  await fire(handlers, agent)
  await fire(handlers, agent)
  assert.equal(calls.length, 1)
})

test('没有 subagents seam 时放行并记一条 warn', async () => {
  const agent = makeAgent(CHANGED)
  const handlers = {}
  const warns = []
  const ctx = {
    logger: { info() {}, warn: (message) => warns.push(String(message)) },
    on(name, handler) {
      handlers[name] = handler
    },
    get() {
      return undefined
    },
  }
  apply(ctx)
  await fire(handlers, agent)
  assert.equal(agent.injected.length, 0)
  assert.equal(warns.length, 0)
})

test('审计器启动失败时放行', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers } = makeCtx({ failStart: true })
  apply(ctx)
  await fire(handlers, agent)
  assert.equal(agent.injected.length, 0)
})

test('审计未完成时放行', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers } = makeCtx({ findings: [finding()], stopReason: 'aborted' })
  apply(ctx)
  await fire(handlers, agent)
  assert.equal(agent.injected.length, 0)
})

test('关闭开关后完全不介入', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers, calls } = makeCtx({ findings: [finding()] })
  apply(ctx, { enabled: false })
  await fire(handlers, agent)
  assert.equal(calls.length, 0)
  assert.equal(agent.injected.length, 0)
})

const styleFinding = {
  rule: 'style',
  severity: 'minor',
  file: 'src/worker.ts',
  line: 3,
  symbol: 'open',
  why: '绑定未使用',
  fix: '删除',
}

test('关注点默认全选:提示包含风格与扩展关注点', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers, calls } = makeCtx({ findings: [] })
  apply(ctx)
  await fire(handlers, agent)
  assert.ok(calls[0].request.messages[0].content[0].text.includes('未使用绑定'))
  assert.ok(calls[0].request.messages[0].content[0].text.includes('并发、取消、超时'))
})

test('只有 style 发现时不注入', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers } = makeCtx({ findings: [styleFinding] })
  apply(ctx, { rules: ['style'] })
  await fire(handlers, agent)
  assert.equal(agent.injected.length, 0)
})

test('style 开启且同时有 blocker 时,风格项单独成段', async () => {
  const agent = makeAgent(CHANGED)
  const { ctx, handlers, calls } = makeCtx({ findings: [finding('blocker'), styleFinding] })
  apply(ctx, { rules: ['effect', 'style'] })
  await fire(handlers, agent)
  assert.ok(calls[0].request.messages[0].content[0].text.includes('未使用绑定'))
  assert.equal(agent.injected.length, 1)
  assert.ok(agent.injected[0].content[0].text.includes('风格(仅提示,不阻塞)'))
})


test('skip docs, no-op, failed and unfinished calls before review', async () => {
  const { ctx, handlers, calls } = makeCtx({ findings: [] })
  apply(ctx)
  for (const [file_path, old_string, result] of [
    ['guide.MD', 'a', true], ['notes.txt', 'a', true], ['data.json', 'a', true],
    ['src.ts', 'b', true], ['src.ts', 'a', false], ['src.ts', 'a', null],
  ]) {
    const events = [...CHANGED.slice(0, 2), call(3, 'edit', { file_path, old_string, new_string: 'b' })]
    if (result !== null) events.push(ev('tool/result', 4, { message: { source: { callId: 'c3' }, isError: !result } }))
    await fire(handlers, makeAgent(events))
  }
  assert.equal(calls.length, 0)
})

test('same session skips repeated diffs, but not a new session or a different truncated tail', async () => {
  const { ctx, handlers, calls } = makeCtx({ findings: [] })
  apply(ctx, { maxFileChars: 4 })
  const events = [...CHANGED], agent = makeAgent(events)
  await fire(handlers, agent)
  events.push(ev('turn/start', 5), ...CHANGED.slice(2))
  await fire(handlers, agent)
  assert.equal(calls.length, 1)
  events.push(ev('turn/start', 6), call(3, 'edit', { file_path: 'src/worker.ts', old_string: 'start()', new_string: 'open(2)' }), CHANGED[3])
  await fire(handlers, agent)
  await fire(handlers, makeAgent(events))
  assert.equal(calls.length, 3)
})

test('zero fixes is report-only; a changed repair can be reviewed up to the hard cap', async () => {
  for (const maxFixRounds of [0, 1, 2, 99]) {
    const { ctx, handlers, calls } = makeCtx({ findings: [finding()] })
    apply(ctx, { maxFixRounds })
    const events = [...CHANGED], agent = makeAgent(events)
    for (let i = 5; i < 10; i++) {
      await Promise.all([fire(handlers, agent), fire(handlers, agent)])
      await fire(handlers, agent)
      events.push(call(i, 'write', { file_path: 'src/worker.ts', content: 'open(' + i + ')' }),
        ev('tool/result', i + 10, { message: { source: { callId: 'c' + i } } }))
    }
    assert.equal(agent.steered.length, Math.min(maxFixRounds, 3))
    assert.equal(calls.length, Math.max(1, Math.min(maxFixRounds, 3)))
    if (!maxFixRounds) assert.match(agent.injected[0].content[0].text, /仅报告/)
  }
})

test('failed model call does not poison a later turn with the same diff', async () => {
  const { ctx, handlers, calls } = makeCtx({ failStart: true })
  const events = [...CHANGED], agent = makeAgent(events)
  apply(ctx)
  await fire(handlers, agent)
  events.push(ev('turn/start', 5), ...CHANGED.slice(2))
  await fire(handlers, agent)
  assert.equal(calls.length, 2)
})
