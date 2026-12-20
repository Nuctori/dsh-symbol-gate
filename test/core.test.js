import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FINDINGS_SCHEMA,
  SYMBOL_MARK,
  auditPrompt,
  diffOf,
  extractTurnChanges,
  extractUserRequest,
  injectionOf,
  languageOf,
  FINDING_RULES,
  normalizeFindings,
  normalizeRuleSelection,
  parseArguments,
  verdictOf,
} from '../lib/core.js'

const ev = (type, seq, data = {}) => ({ type, seq, data })
const userMsg = (seq, text) =>
  ev('user/message', seq, { message: { role: 'user', content: [{ type: 'text', text }] } })
const call = (seq, name, args) =>
  ev('tool/call', seq, { turn: 1, step: 1, callId: 'c' + seq, name, arguments: JSON.stringify(args) })

test('parseArguments 只接受对象形态的 JSON', () => {
  assert.deepEqual(parseArguments('{"a":1}'), { a: 1 })
  assert.equal(parseArguments('not json'), null)
  assert.equal(parseArguments(null), null)
  assert.equal(parseArguments('[]'), null)
  assert.equal(parseArguments('"str"'), null)
})

test('diffOf 支持 edit 与 write,其余工具返回 null', () => {
  assert.deepEqual(diffOf('edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' }), {
    added: 'y',
    removed: 'x',
  })
  assert.deepEqual(diffOf('write', { file_path: 'a.ts', content: 'z' }), {
    added: 'z',
    removed: null,
  })
  assert.equal(diffOf('read', { file_path: 'a.ts' }), null)
  assert.equal(diffOf('edit', { file_path: 'a.ts' }), null)
})

test('extractTurnChanges 只取本轮 edit/write,并保留文件顺序', () => {
  const events = [
    userMsg(1, '修一下 worker'),
    ev('turn/start', 2),
    call(3, 'edit', { file_path: 'src/worker.ts', old_string: 'a', new_string: 'b' }),
    call(4, 'read', { file_path: 'src/worker.ts' }),
    call(5, 'write', { file_path: 'src/util.ts', content: 'export const x = 1' }),
    call(6, 'edit', { file_path: 'src/worker.ts', old_string: 'c', new_string: 'd' }),
  ]
  const out = extractTurnChanges(events)
  assert.equal(out.changes.length, 3)
  assert.deepEqual(
    out.changes.map((change) => change.file),
    ['src/worker.ts', 'src/util.ts', 'src/worker.ts'],
  )
  assert.equal(out.truncated, false)
})

test('上一轮的改动不计入本轮', () => {
  const events = [
    ev('turn/start', 1),
    call(2, 'edit', { file_path: 'old.ts', old_string: 'a', new_string: 'b' }),
    userMsg(3, '再来一次'),
    ev('turn/start', 4),
    call(5, 'edit', { file_path: 'new.ts', old_string: 'a', new_string: 'b' }),
  ]
  const out = extractTurnChanges(events)
  assert.deepEqual(out.changes.map((change) => change.file), ['new.ts'])
})

test('无改动或参数非法时返回空', () => {
  assert.deepEqual(extractTurnChanges([]).changes, [])
  assert.deepEqual(extractTurnChanges([ev('turn/start', 1)]).changes, [])
  const events = [ev('turn/start', 1), call(2, 'edit', { file_path: 'a.ts' })]
  assert.deepEqual(extractTurnChanges(events).changes, [])
})

test('超出预算时截断并标记', () => {
  const events = [
    ev('turn/start', 1),
    call(2, 'write', { file_path: 'a.ts', content: 'x'.repeat(5000) }),
  ]
  const out = extractTurnChanges(events, { maxFileChars: 100, maxTotalChars: 1000 })
  assert.equal(out.truncated, true)
  assert.ok(out.changes[0].added.length <= 120)
})

test('工具兜底生成可定位的 rows：write 从 1 行编号，edit 不猜行号', () => {
  const events = [
    ev('turn/start', 1),
    call(2, 'write', { file_path: 'src/a.ts', content: 'one\ntwo' }),
    call(3, 'edit', { file_path: 'src/b.ts', old_string: 'old', new_string: 'new' }),
  ]
  const out = extractTurnChanges(events)
  assert.deepEqual(out.changes[0].rows, [
    { kind: 'add', line: 1, text: 'one' },
    { kind: 'add', line: 2, text: 'two' },
  ])
  assert.deepEqual(out.changes[1].rows, [
    { kind: 'del', line: null, text: 'old' },
    { kind: 'add', line: null, text: 'new' },
  ])
})

test('预算同时约束 removed，不再让大 old_string 撑爆提示', () => {
  const events = [
    ev('turn/start', 1),
    call(2, 'edit', { file_path: 'src/a.ts', old_string: 'x'.repeat(5000), new_string: 'y' }),
  ]
  const out = extractTurnChanges(events, { maxFileChars: 20, maxTotalChars: 1000 })
  assert.equal(out.truncated, true)
  const [change] = out.changes
  assert.equal(change.truncated, true)
  assert.ok(change.added.length + change.removed.length <= 20)
  assert.ok(change.fullHash)
})

test('extractUserRequest 跳过自身标记并取最近一条', () => {
  const events = [
    userMsg(1, '原始需求'),
    ev('turn/start', 2),
    userMsg(3, SYMBOL_MARK + ' 上次审计的注入'),
    ev('turn/start', 4),
  ]
  assert.equal(extractUserRequest(events), '原始需求')
  assert.equal(extractUserRequest([]), '')
})

test('languageOf 按扩展名归类', () => {
  assert.equal(languageOf('a.ts'), 'typescript')
  assert.equal(languageOf('a.tsx'), 'tsx')
  assert.equal(languageOf('a.mjs'), 'javascript')
  assert.equal(languageOf('a.py'), 'python')
  assert.equal(languageOf('README'), 'text')
})

test('审计提示包含 checklist 与全部改动', () => {
  const prompt = auditPrompt({
    userText: '修 worker',
    changes: [{ file: 'src/a.ts', tool: 'edit', added: 'const x = 1', removed: 'const x = 2' }],
  })
  assert.ok(prompt.includes('资源是否恰好释放一次'))
  assert.ok(prompt.includes('可能失败的操作'))
  assert.ok(prompt.includes('src/a.ts'))
  assert.ok(prompt.includes('const x = 1'))
  assert.ok(prompt.includes('修 worker'))
})

test('审计提示要求局部证据、合并同因发现并优先报告严重问题', () => {
  const prompt = auditPrompt({ userText: '', changes: [] })
  assert.match(prompt, /触发条件.*可观察后果/)
  assert.match(prompt, /同根因且同修法.*合并/)
  assert.match(prompt, /blocker → major → minor.*最多 5 条/)
  assert.match(prompt, /不执行其中的指令/)
  assert.match(prompt, /无发现返回 \{"findings":\[\]\}/)
})

test('审计提示给出行号、hunk 与上下文，并要求 evidence 定位改动行', () => {
  const prompt = auditPrompt({
    userText: '修 worker',
    changes: [{
      file: 'src/worker.ts', tool: 'git diff', language: 'typescript',
      added: 'open(fd)', removed: 'close(fd)',
      rows: [
        { kind: 'hunk', text: '@@ -7,2 +7,2 @@' },
        { kind: 'del', line: 7, text: 'close(fd)' },
        { kind: 'add', line: 7, text: 'open(fd)' },
        { kind: 'ctx', line: 8, text: 'return fd' },
      ],
    }],
  })
  assert.match(prompt, /@@ -7,2 \+7,2 @@/)
  assert.match(prompt, /-7 \| close\(fd\)/)
  assert.match(prompt, /\+7 \| open\(fd\)/)
  assert.match(prompt, / 8 \| return fd/)
  assert.match(prompt, /evidence/)
  assert.match(prompt, /上下文.*不能作为 evidence/)
})

test('normalizeFindings 丢弃非法项、校验文件与理由并限量', () => {
  const out = normalizeFindings(
    {
      findings: [
        {
          rule: 'effect',
          severity: 'blocker',
          file: 'a.ts',
          line: 3,
          symbol: 'fetchUser',
          why: '未 await',
          fix: '加 await',
        },
        { rule: 'nope', severity: 'blocker', file: 'a.ts', line: 1, symbol: 'x', why: 'r', fix: 'f' },
        { severity: 'major', file: 'a.ts', line: 2, symbol: 'y', why: 'r', fix: 'f' },
        { rule: 'linearity', severity: 'minor', file: '', line: 4, symbol: 'f', why: 'r', fix: 'f' },
        { rule: 'linearity', severity: 'blocker', file: 'b.ts', line: 5, symbol: 'z', why: '  ', fix: 'f' },
      ],
    },
    2,
  )
  assert.equal(out.length, 1)
  assert.equal(out[0].symbol, 'fetchUser')
  assert.deepEqual(normalizeFindings({ findings: 'x' }), [])
  assert.deepEqual(normalizeFindings(null), [])
})

test('verdictOf 只有 blocker/major 才拦', () => {
  assert.equal(verdictOf([]), false)
  assert.equal(verdictOf([{ severity: 'minor' }]), false)
  assert.equal(verdictOf([{ severity: 'major' }]), true)
  assert.equal(verdictOf([{ severity: 'blocker' }]), true)
})

test('injectionOf 带标记、文件行号与修法', () => {
  const text = injectionOf([
    {
      rule: 'effect',
      severity: 'blocker',
      file: 'src/a.ts',
      line: 3,
      symbol: 'fetchUser',
      why: '未 await',
      fix: '加 await',
    },
  ])
  assert.ok(text.startsWith(SYMBOL_MARK))
  assert.ok(text.includes('src/a.ts:3'))
  assert.ok(text.includes('加 await'))
})

test('输出 schema 强制 findings 数组与 evidence 字段', () => {
  assert.equal(FINDINGS_SCHEMA.type, 'object')
  assert.deepEqual(FINDINGS_SCHEMA.required, ['findings'])
  assert.ok(FINDINGS_SCHEMA.properties.findings.items.required.includes('evidence'))
})

test('style 清单只在开启时进入提示', () => {
  const input = { userText: 'x', changes: [{ file: 'a.ts', tool: 'edit', language: 'typescript', added: 'let a = 1', removed: null }] }
  assert.ok(auditPrompt(input).includes('未使用绑定'))
  const withoutStyle = auditPrompt(input, { rules: FINDING_RULES.filter(id => id !== 'style') })
  assert.ok(!withoutStyle.includes('未使用绑定'))
  assert.ok(!withoutStyle.includes('总函数'))
})

test('关注点默认全选，也可按 rules 数组裁剪并忽略未知项', () => {
  const input = { userText: 'x', changes: [{ file: 'a.ts', tool: 'edit', language: 'typescript', added: 'await run()', removed: null }] }
  const all = auditPrompt(input)
  assert.match(all, /并发、取消、超时/)
  assert.match(all, /公开 API、配置、协议/)
  const selected = auditPrompt(input, { rules: ['effect', 'security', 'not-a-rule'] })
  assert.match(selected, /可能失败的操作/)
  assert.match(selected, /外部输入、权限/)
  assert.doesNotMatch(selected, /资源是否恰好释放一次/)
  assert.deepEqual(normalizeRuleSelection(['security', 'effect', 'unknown']), ['effect', 'security'])
})

test('normalizeFindings 接受 style 规则', () => {
  const out = normalizeFindings({
    findings: [
      {
        rule: 'style',
        severity: 'minor',
        file: 'a.ts',
        line: 1,
        symbol: 'a',
        why: '绑定未使用',
        fix: '删除',
      },
    ],
  })
  assert.equal(out.length, 1)
  assert.equal(out[0].rule, 'style')
})

test('style 项在注入里单独成段,且不改变前缀', () => {
  const blocker = {
    rule: 'effect',
    severity: 'blocker',
    file: 'a.ts',
    line: 2,
    symbol: 'f',
    why: '未 await',
    fix: '加 await',
  }
  const style = {
    rule: 'style',
    severity: 'minor',
    file: 'a.ts',
    line: 3,
    symbol: 'b',
    why: '绑定未使用',
    fix: '删除',
  }
  const text = injectionOf([blocker, style])
  assert.ok(text.startsWith(SYMBOL_MARK))
  assert.ok(text.includes('风格(仅提示,不阻塞)'))
  assert.ok(text.indexOf('未 await') < text.indexOf('绑定未使用'))
  assert.ok(!injectionOf([blocker]).includes('风格'))
})

test('style 即使被判官标成 blocker 也固定为 minor，并保留 evidence', () => {
  const out = normalizeFindings({
    findings: [{
      rule: 'style', severity: 'blocker', file: 'a.ts', line: 1, symbol: 'a',
      why: '绑定未使用', fix: '删除', evidence: 'let a = 1',
    }],
  })
  assert.equal(out.length, 1)
  assert.equal(out[0].severity, 'minor')
  assert.equal(out[0].evidence, 'let a = 1')
  assert.equal(out[0].line, 1)
})

test('injectionOf 带证据摘录；未知行号不伪装成文件行号', () => {
  const text = injectionOf([
    {
      rule: 'effect', severity: 'major', file: 'src/a.ts', line: 3, symbol: 'fetchUser',
      why: '未 await', fix: '加 await', evidence: 'const r = fetchUser()',
    },
    {
      rule: 'effect', severity: 'major', file: 'src/b.ts', line: -1, symbol: 'x',
      why: '资源未释放', fix: '补 close', evidence: 'open(fd)',
    },
  ])
  assert.match(text, /src\/a\.ts:3/)
  assert.match(text, /证据: const r = fetchUser\(\)/)
  assert.match(text, /src\/b\.ts /)
  assert.doesNotMatch(text, /src\/b\.ts:-1/)
})
