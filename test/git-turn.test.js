import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

/**
 * A turn fixture with a real Git repository, so the net-change collector and the
 * tool-payload fallback are exercised exactly as the host drives them.
 *
 * `start()` runs the pre-step baseline, `stop()` closes the turn. Tool calls are
 * appended to the session log; writing them to disk is the caller's job when the
 * case is about a change that actually landed.
 */
function fixture(t, { repo = true, config = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'symbol-gate-turn-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd })
  const disk = (name, value) => writeFileSync(join(cwd, name), value)
  if (repo) {
    git('init', '-q')
    disk('.gitignore', 'ignored.js\n')
    disk('tracked.js', 'tracked value\n')
    git('add', '.')
  }
  const handlers = new Map(), prompts = []
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '修一下资源泄漏' }] } } },
  ]
  const agent = {
    model: { current: () => ({ provider: 'test', model: 'test' }) },
    session: { header: { cwd, delegationDepth: 0 }, snapshotEvents: () => events },
    injected: [], steered: [],
    inject(text) { this.injected.push(text) },
    steer(text) { this.steered.push(text) },
  }
  const llm = {
    async *stream(request) {
      prompts.push(request.messages[0].content[0].text)
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ findings: [] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  apply({
    logger: { info() {}, warn() {} },
    on: (name, handler) => handlers.set(name, handler),
    get: (name) => (name === 'llm' ? llm : undefined),
  }, config)
  return {
    cwd, git, disk, prompts, events,
    start: () => handlers.get('agent/pre-step')({ agent, turn: 1, step: 1 }, () => ({ kind: 'continue' })),
    stop: () => handlers.get('agent/turn-stopping')({ agent, turn: 1 }),
    write: (file_path, content) => events.push({ type: 'tool/call', seq: events.length + 1, data: { name: 'write', arguments: JSON.stringify({ file_path, content }) } }),
    edit: (file_path, old_string, new_string) => events.push({ type: 'tool/call', seq: events.length + 1, data: { name: 'edit', arguments: JSON.stringify({ file_path, old_string, new_string }) } }),
  }
}

test('Git 净变化进入审计，未动的文件与暂存区内容不进入', async (t) => {
  const f = fixture(t)
  await f.start()
  f.write('tracked.js', 'shell rewritten\n')
  f.disk('tracked.js', 'shell rewritten\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /shell rewritten/)
  // 旧内容只作为「被替换的旧内容」出现，不是被当成新增。
  assert.match(f.prompts[0], /被替换的旧内容:\n```\ntracked value/)
})

test('工具改动被撤销、工作树无净变化时不审', async (t) => {
  const f = fixture(t)
  await f.start()
  f.write('tracked.js', 'transient payload never landed')
  await f.stop()
  assert.equal(f.prompts.length, 0)
})

test('被 .gitignore 排除的文件 Git 看不见，仍由工具入参兜底审计', async (t) => {
  const f = fixture(t)
  await f.start()
  f.write('ignored.js', 'open(fd)\n')
  f.disk('ignored.js', 'open(fd)\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /ignored\.js/)
  assert.match(f.prompts[0], /open\(fd\)/)
})

test('Git 仓库之外的绝对路径改动仍由工具入参兜底审计', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'symbol-gate-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  const file = join(outside, 'probe.mjs')
  writeFileSync(file, 'acquire()\n')
  const f = fixture(t)
  await f.start()
  f.write(file, 'acquire()\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /probe\.mjs/)
  assert.match(f.prompts[0], /acquire\(\)/)
})

test('Git 可见改动与 Git 盲区改动同时存在时都审且不重复', async (t) => {
  const f = fixture(t)
  await f.start()
  f.write('tracked.js', 'shell rewritten\n')
  f.disk('tracked.js', 'shell rewritten\n')
  f.edit('ignored.js', 'old\n', 'edited ignore\n')
  f.disk('ignored.js', 'edited ignore\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /shell rewritten/)
  assert.match(f.prompts[0], /edited ignore/)
  assert.equal(f.prompts[0].split('shell rewritten').length - 1, 1)
})

test('非 Git 仓库回退到工具入参', async (t) => {
  const f = fixture(t, { repo: false })
  await f.start()
  f.write('fallback.js', 'fallback payload\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /fallback payload/)
})

test('Git 预算不足时不审工作树，但保留工具入参兜底', async (t) => {
  const f = fixture(t, { config: { gitMaxBytes: 1 } })
  await f.start()
  f.write('fallback.js', 'budget payload\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /budget payload/)
})
