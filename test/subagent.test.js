import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

/**
 * Subagent turns must be audited on their own account: the child is the actor
 * that can fix its own code, and each agent sees only its own events, so nothing
 * is audited twice.
 */
function run({ origin = 'subagent', depth = 1 }) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { message: { role: 'user', source: { kind: origin === 'subagent' ? 'agent' : 'user' }, content: [{ type: 'text', text: '把 store 写好' }] } } },
    { type: 'tool/call', seq: 3, data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/store.ts', content: 'export const fd = open()' }) } },
  ]
  const handlers = new Map()
  const prompts = []
  const agent = {
    model: { current: () => ({ provider: 'test', model: 'test' }) },
    session: { header: { origin, delegationDepth: depth }, snapshotEvents: () => events },
    injected: [], steered: [],
    inject(text) { this.injected.push(text) },
    steer(text) { this.steered.push(text) },
  }
  apply({
    logger: { info() {}, warn() {} },
    on: (name, handler) => handlers.set(name, handler),
    get: (name) => (name === 'llm' ? {
      async *stream(request) {
        prompts.push(request.messages[0].content[0].text)
        yield { type: 'text-delta', index: 0, text: JSON.stringify({
          findings: [{ rule: 'effect', severity: 'blocker', file: 'src/store.ts', line: 1, symbol: 'fd', why: '资源未释放', fix: '补 close' }],
        }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } : undefined),
  }, {})
  return { agent, handlers, prompts, stop: () => handlers.get('agent/turn-stopping')({ agent, turn: 1 }) }
}

test('子代理回合的写入同样进入审计，并 steer 子代理自己', async () => {
  const gate = run({})
  await gate.stop()
  assert.equal(gate.prompts.length, 1, '子代理的改动必须送审')
  assert.match(gate.prompts[0], /src\/store\.ts/)
  assert.match(gate.prompts[0], /把 store 写好/, '子代理的委派任务就是它的“用户请求”')
  assert.equal(gate.agent.injected.length, 1)
  assert.equal(gate.agent.steered.length, 1)
})

test('没有可审内容时子代理回合不发起审计', async () => {
  const gate = run({})
  // 抽掉写入，只留空回合
  gate.agent.session.snapshotEvents = () => [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { message: { role: 'user', source: { kind: 'agent' }, content: [{ type: 'text', text: '只读任务' }] } } },
  ]
  await gate.stop()
  assert.equal(gate.prompts.length, 0)
})
