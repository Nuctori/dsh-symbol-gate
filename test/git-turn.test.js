import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { apply } from '../lib/index.js'
import { mergeChanges } from '../lib/git-turn.js'

/**
 * A turn fixture with a real Git repository, so the net-change collector and the
 * tool-payload fallback are exercised exactly as the host drives them.
 *
 * `start()` runs the pre-step baseline, `stop()` closes the turn. Tool calls are
 * appended to the session log; writing them to disk is the caller's job when the
 * case is about a change that actually landed.
 */
function fixture(t, { repo = true, config = {}, findings = [] } = {}) {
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
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ findings }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  apply({
    logger: { info() {}, warn() {} },
    on: (name, handler) => handlers.set(name, handler),
    get: (name) => (name === 'llm' ? llm : undefined),
  }, config)
  return {
    cwd, git, disk, prompts, events, injected: agent.injected,
    start: () => handlers.get('agent/pre-step')({ agent, turn: 1, step: 1 }, () => ({ kind: 'continue' })),
    stop: (signal) => handlers.get('agent/turn-stopping')({ agent, turn: 1, signal }),
    write: (file_path, content) => events.push({ type: 'tool/call', seq: events.length + 1, data: { name: 'write', arguments: JSON.stringify({ file_path, content }) } }),
    edit: (file_path, old_string, new_string) => events.push({ type: 'tool/call', seq: events.length + 1, data: { name: 'edit', arguments: JSON.stringify({ file_path, old_string, new_string }) } }),
  }
}

test('Git 净变化进入审计，old 行以删除行出现并带 Git 行号', async (t) => {
  const f = fixture(t)
  await f.start()
  f.write('tracked.js', 'shell rewritten\n')
  f.disk('tracked.js', 'shell rewritten\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /shell rewritten/)
  assert.match(f.prompts[0], /@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/)
  // 旧内容只作为删除行出现，不是被当成新增。
  assert.match(f.prompts[0], /-1 \| tracked value/)
  assert.match(f.prompts[0], /\+1 \| shell rewritten/)
})

test('Git 提示保留编号上下文，context 不被当成改动行', async (t) => {
  const f = fixture(t)
  f.disk('tracked.js', 'a\nb\nc\nd\ne\n')
  await f.start()
  f.write('tracked.js', 'a\nb\nX\nd\ne\n')
  f.disk('tracked.js', 'a\nb\nX\nd\ne\n')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /@@ -\d+,\d+ \+\d+,\d+ @@/)
  assert.match(f.prompts[0], / 1 \| a/)
  assert.match(f.prompts[0], / 2 \| b/)
  assert.match(f.prompts[0], /-3 \| c/)
  assert.match(f.prompts[0], /\+3 \| X/)
  assert.match(f.prompts[0], / 4 \| d/)
  assert.match(f.prompts[0], / 5 \| e/)
})

test('Git 行号从 evidence 重锚，注入使用真实文件行号', async (t) => {
  const f = fixture(t, {
    findings: [{
      rule: 'effect', severity: 'major', file: 'tracked.js', line: 99, symbol: 'x',
      why: '资源未释放', fix: '补 close', evidence: 'shell rewritten',
    }],
  })
  await f.start()
  f.write('tracked.js', 'shell rewritten\n')
  f.disk('tracked.js', 'shell rewritten\n')
  await f.stop()
  assert.equal(f.injected.length, 1)
  assert.match(f.injected[0].content[0].text, /tracked\.js:1/)
  assert.match(f.injected[0].content[0].text, /证据: shell rewritten/)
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

test('Git 采集中取消后，同回合重试仍能审到仅 Shell 写入的变化', async (t) => {
  const f = fixture(t)
  await f.start()
  f.events.push({ type: 'tool/call', data: { name: 'pwsh' } })
  f.disk('new.js', 'shell-only retry evidence\n')
  const controller = new AbortController()
  const stopped = f.stop(controller.signal)
  controller.abort()
  await stopped
  assert.equal(f.prompts.length, 0)
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /shell-only retry evidence/)
})

test('路径按 Git 快照口径归一化：看得见的丢弃入参，仓内未收录与仓外保留', () => {
  const cwd = resolve(process.cwd(), 'repo-under-test')
  const merged = mergeChanges(
    { cwd, changes: [], visible: new Set(['src/a.ts']) },
    [
      // Backslash/slash folding is unconditional: Git prints '/', hosts pass '\'.
      { file: join('src', 'a.ts'), added: 'visible through the platform separator' },
      // Case folding only matches what Windows itself considers one file.
      { file: 'SRC/A.TS', added: 'visible through case folding on Windows' },
      { file: join('src', 'ignored.ts'), added: 'in the repo but absent from the snapshot' },
      { file: resolve(process.cwd(), 'outside', 'x.ts'), added: 'outside the repository' },
    ],
  )
  const files = merged.map((change) => change.file)
  assert.ok(!files.includes(join('src', 'a.ts')))
  assert.equal(files.includes('SRC/A.TS'), process.platform !== 'win32')
  assert.ok(files.includes(join('src', 'ignored.ts')))
  assert.ok(files.includes(resolve(process.cwd(), 'outside', 'x.ts')))
})

test('采集结果缺 visible 时不当作“都看得见”，入参照样进审计', () => {
  const cwd = resolve(process.cwd(), 'repo-under-test')
  const merged = mergeChanges({ cwd, changes: [] }, [{ file: join('src', 'a.ts'), added: 'never dropped' }])
  assert.deepEqual(merged.map((change) => change.added), ['never dropped'])
})


test('discussion and read-only turns ignore concurrent edits', async t => {
  const f = fixture(t)
  await f.start()
  f.disk('tracked.js', 'unrelated')
  await f.stop()
  f.events.push({ type: 'tool/call', data: { name: 'read' } })
  await f.stop()
  f.write('README.md', 'documentation')
  await f.stop()
  assert.equal(f.prompts.length, 0)
})

test('shell-only edits keep Lua but exclude documents before snapshot budgets', async t => {
  const f = fixture(t, { config: { gitMaxBytes: 100 } })
  await f.start()
  f.events.push({ type: 'tool/call', data: { name: 'bash' } })
  f.disk('README.md', 'private docs'.repeat(500))
  await f.stop()
  assert.equal(f.prompts.length, 0)
  f.disk('server.lua', 'return 42')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /server.lua/)
  assert.doesNotMatch(f.prompts[0], /private docs/)
})

test('empty write can remove real code in a Git workspace', async t => {
  const f = fixture(t)
  await f.start()
  f.write('tracked.js', '')
  f.disk('tracked.js', '')
  await f.stop()
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /tracked value/)
})
