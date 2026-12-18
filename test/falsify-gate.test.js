import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

/**
 * Integration: the falsifier sits between the auditor and the injection.
 * These cases pin the two directions that matter — a refuted blocker must not be
 * injected (or steered), and a survivor must still be.
 */
function run({ findings, editFile = 'src/worker.ts', config = {} }) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '修一下 worker' }] } } },
    { type: 'tool/call', seq: 3, data: { name: 'edit', arguments: JSON.stringify({ file_path: editFile, old_string: 'a', new_string: 'b' }) } },
  ]
  const handlers = new Map()
  const prompts = []
  const agent = {
    model: { current: () => ({ provider: 'test', model: 'test' }) },
    session: { header: { delegationDepth: 0 }, snapshotEvents: () => events },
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
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ findings }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } : undefined),
  }, config)
  return { agent, handlers, prompts, stop: () => handlers.get('agent/turn-stopping')({ agent, turn: 1 }) }
}

const finding = (over = {}) => ({
  rule: 'effect', severity: 'blocker', file: 'src/worker.ts', line: 1, symbol: 'fd',
  why: '资源未释放', fix: '补 close', ...over,
})

test('自相矛盾的 blocker 被降级后不再注入、也不再 steer', async () => {
  const gate = run({ findings: [finding({ file: 'src/invented.ts' })] })
  await gate.stop()
  assert.equal(gate.prompts.length, 1, '审计照常发起')
  assert.equal(gate.agent.injected.length, 0)
  assert.equal(gate.agent.steered.length, 0)
})

test('站得住的 blocker 仍然注入并 steer', async () => {
  const gate = run({ findings: [finding()] })
  await gate.stop()
  assert.equal(gate.agent.injected.length, 1)
  assert.equal(gate.agent.steered.length, 1)
})

test('关掉 falsify 后回到原行为（自相矛盾的也注入）', async () => {
  const gate = run({ findings: [finding({ file: 'src/invented.ts' })], config: { falsify: false } })
  await gate.stop()
  assert.equal(gate.agent.injected.length, 1)
})

test('混合情形：被反驳的降级、其余照旧，注入里保留判官的修法', async () => {
  const gate = run({ findings: [finding(), finding({ file: 'src/invented.ts', symbol: 'x' })] })
  await gate.stop()
  assert.equal(gate.agent.injected.length, 1)
  const text = gate.agent.injected[0].content[0].text
  assert.match(text, /补 close/)
  assert.match(text, /src\/invented\.ts/)
})

test('证据引用不到改动行时降级且不注入', async () => {
  const gate = run({ findings: [finding({ evidence: 'bogus()' })] })
  await gate.stop()
  assert.equal(gate.prompts.length, 1)
  assert.equal(gate.agent.injected.length, 0)
  assert.equal(gate.agent.steered.length, 0)
})

test('工具兜底 edit 证据命中：注入带证据摘录，不伪造行号', async () => {
  const gate = run({ findings: [finding({ line: 42, evidence: 'b' })] })
  await gate.stop()
  assert.equal(gate.agent.injected.length, 1)
  const text = gate.agent.injected[0].content[0].text
  assert.match(text, /src\/worker\.ts /)
  assert.doesNotMatch(text, /src\/worker\.ts:-1/)
  assert.match(text, /证据: b/)
})
