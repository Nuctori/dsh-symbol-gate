import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

const isSymbol = new URL(import.meta.url).pathname.includes('dsh-symbol-gate')
const verdict = isSymbol
  ? { findings: [{ rule: 'effect', severity: 'blocker', file: 'sample.js', line: 1, symbol: 'open', why: 'not closed', fix: 'close it' }] }
  : { verdict: 'drift', reason: 'unrelated', confidence: 0.99 }
const event = (type, seq, data) => ({ type, seq, data })
const msg = (kind, text) => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const human = 'real human task, not a reminder'
function fixture({ depth = 0, source = 'user', llm = true, stream, timeoutMs = 100, legacyReject = false } = {}) {
  const requests = [], injected = [], steered = [], legacyCalls = []
  const events = [event('turn/start', 1, { turn: 1 }), event('user/message', 2, msg(source, human)),
    event('user/message', 3, msg('runtime-context', 'DO_NOT_INCLUDE_RUNTIME_REMINDER')),
    event('tool/call', 4, { name: 'write', arguments: JSON.stringify({ file_path: 'sample.js', content: 'open()' }) }),
    event('assistant/message', 5, { message: { content: [{ type: 'text', text: 'unrelated final answer' }] } })]
  const agent = { session: { header: { delegationDepth: depth }, snapshotEvents: () => events },
    model: { current: () => ({ provider: 'test', model: 'test' }) },
    inject: (m) => injected.push(m), steer: (m) => steered.push(m) }
  const hostLlm = { async stream(options) { requests.push(options); return stream ? stream(options) : (async function* () {
    yield { type: 'text-delta', index: 0, text: JSON.stringify(verdict) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })() } }
  let hook
  const services = { llm: llm ? hostLlm : undefined, subagents: { async startActivation(request) { legacyCalls.push(request); if (legacyReject) throw Error('toolFilter rejected'); return { result: Promise.resolve({ stopReason: 'completed', structured: verdict }) } } } }
  apply({ on(_name, cb) { hook = cb }, get(key) { return services[key] } }, { timeoutMs })
  return { run: (signal) => hook({ agent, turn: 1, signal }), requests, injected, steered, legacyCalls, events }
}

test('真实 V4 主回合使用无工具模型流，持续返工最多一次', async () => {
  const f = fixture()
  await f.run()
  await f.run()
  assert.equal(f.requests.length, 1)
  assert.equal(f.legacyCalls.length, 0)
  assert.deepEqual(f.requests[0].tools, [])
  assert.equal(f.requests[0].messages.length, 1)
  assert.match(f.requests[0].messages[0].content[0].text, new RegExp(human))
  assert.doesNotMatch(f.requests[0].messages[0].content[0].text, /DO_NOT_INCLUDE_RUNTIME_REMINDER/)
  assert.equal(f.injected.length, 1)
  assert.equal(f.steered.length, 1)
})

test('子回合、非用户来源、缺模型服务都不启动审查', async () => {
  // Subagent turns are audited on their own account since 1ab0b0e+ (see
  // subagent.test.js); what stays forbidden here: a non-user source at the root,
  // and a missing model service.
  for (const options of [{ source: 'plugin:fixture' }, { llm: false, legacyReject: true }]) {
    const f = fixture(options)
    await f.run()
    assert.equal(f.requests.length + f.legacyCalls.length + f.steered.length, 0)
  }
})

test('模型不响应或忽略取消时，收尾仍有上界且不返工', { timeout: 1200 }, async () => {
  for (const stream of [() => new Promise(() => {}), () => ({ [Symbol.asyncIterator]() { return this }, next: () => new Promise(() => {}), return: () => new Promise(() => {}) })]) {
    const f = fixture({ timeoutMs: 15, stream })
    await f.run()
    assert.equal(f.requests.length, 1)
    assert.equal(f.requests[0].signal.aborted, true)
    assert.equal(f.injected.length + f.steered.length, 0)
  }
})

 test('模型试图调用工具时不执行也不回注', async () => {
  const f = fixture({ stream: async function* () {
    yield { type: 'tool-call-delta', id: 'x', name: 'write', index: 0, argumentsDelta: '{}' }
    yield { type: 'text-delta', index: 1, text: JSON.stringify(verdict) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } })
  await f.run()
  assert.equal(f.requests.length, 1)
  assert.equal(f.injected.length + f.steered.length, 0)
})