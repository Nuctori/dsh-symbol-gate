import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createCSharpContext, mergeLineRanges, rangesOfRows } from '../lib/csharp-context.js'
import { formatCSharpContext } from '../lib/csharp-format.js'
import { auditPrompt } from '../lib/core.js'

function responseFile(path, overrides = {}) {
  return {
    path,
    mode: 'semantic',
    project: { name: 'P', path: '/repo/P.csproj', reason: 'nearest-csproj', documentCount: 1 },
    header: 'using System;\nnamespace N\n{',
    headerTruncated: false,
    members: [],
    types: [],
    diagnostics: [],
    symbols: [],
    references: [],
    warnings: [],
    ...overrides,
  }
}

class FakeChild extends EventEmitter {
  constructor(onRequest) {
    super()
    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.killed = false
    this.buffer = ''
    this.stdin.on('data', chunk => {
      this.buffer += chunk.toString('utf8')
      for (;;) {
        const newline = this.buffer.indexOf('\n')
        if (newline < 0) break
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        if (!line.trim()) continue
        onRequest(JSON.parse(line), this)
      }
    })
  }

  respond(request, files) {
    this.stdout.write(`${JSON.stringify({ id: request.id, ok: true, analyzer: 'roslyn-csharp', elapsedMs: 1, files, warnings: [] })}\n`)
  }

  kill() {
    if (this.killed) return true
    this.killed = true
    this.emit('exit', 0, 'SIGTERM')
    return true
  }
}

function setup({ config = {}, timeoutMs = 2000, onRequest = () => {}, existsSync } = {}) {
  const children = []
  const traces = []
  const options = {
    trace: text => traces.push(text),
    spawnImpl: (command, args, spawnOptions) => {
      const child = new FakeChild(onRequest)
      children.push({ child, command, args, options: spawnOptions })
      return child
    },
  }
  if (existsSync) options.existsSync = existsSync
  const manager = createCSharpContext(
    { analyzerPath: 'fake.dll', dotnetPath: 'custom-dotnet', timeoutMs, ...config },
    options,
  )
  return { manager, children, traces }
}

const editRows = () => [
  { kind: 'hunk', text: '@@ -10,3 +10,3 @@' },
  { kind: 'ctx', line: 10, text: 'before' },
  { kind: 'del', line: 11, text: 'old' },
  { kind: 'add', line: 11, text: 'new' },
  { kind: 'ctx', line: 12, text: 'after' },
]

test('rangesOfRows：git hunk 的新行、context 与删除锚点', () => {
  const ranges = rangesOfRows(editRows())
  assert.deepEqual(ranges, {
    changed: [{ start: 11, end: 11 }],
    context: [{ start: 10, end: 12 }],
    anchors: [{ start: 11, end: 11 }],
  })
})

test('rangesOfRows：hunk 边界处的删除与跨 hunk 纯删除', () => {
  assert.deepEqual(
    rangesOfRows([
      { kind: 'hunk', text: '@@ -20,1 +19,0 @@' },
      { kind: 'del', line: 20, text: 'removed' },
    ]),
    { changed: [], context: [], anchors: [{ start: 20, end: 20 }] },
  )
  assert.deepEqual(
    rangesOfRows([
      { kind: 'hunk', text: '@@ -1,2 +0,0 @@' },
      { kind: 'del', line: 1, text: 'a' },
      { kind: 'del', line: 2, text: 'b' },
      { kind: 'hunk', text: '@@ -10,1 +4,0 @@' },
      { kind: 'del', line: 10, text: 'c' },
    ]),
    { changed: [], context: [], anchors: [{ start: 1, end: 1 }, { start: 5, end: 5 }] },
  )
})

test('rangesOfRows：hunk 末尾删除锚定在最后一个新行之后；无行号的工具 edit 返回空', () => {
  assert.deepEqual(
    rangesOfRows([
      { kind: 'hunk', text: '@@ -1,3 +1,2 @@' },
      { kind: 'ctx', line: 1, text: 'a' },
      { kind: 'del', line: 2, text: 'gone' },
      { kind: 'hunk', text: '@@ -20,1 +4,0 @@' },
      { kind: 'del', line: 20, text: 'gone too' },
    ]),
    { changed: [], context: [{ start: 1, end: 1 }], anchors: [{ start: 2, end: 2 }, { start: 5, end: 5 }] },
  )
  assert.deepEqual(
    rangesOfRows([
      { kind: 'del', line: null, text: 'old' },
      { kind: 'add', line: null, text: 'new' },
    ]),
    { changed: [], context: [], anchors: [] },
  )
  assert.deepEqual(
    rangesOfRows([
      { kind: 'add', line: 1, text: 'first' },
      { kind: 'add', line: 2, text: 'second' },
    ]),
    { changed: [{ start: 1, end: 2 }], context: [{ start: 1, end: 2 }], anchors: [] },
  )
})

test('mergeLineRanges 合并重叠与相邻范围', () => {
  assert.deepEqual(
    mergeLineRanges([{ start: 4, end: 4 }, { start: 1, end: 1 }, { start: 2, end: 2 }, { start: 3, end: 5 }]),
    [{ start: 1, end: 5 }],
  )
})

test('分析请求：C# 改动才发送，且带上 changed/context/删除锚点', async (t) => {
  const requests = []
  const { manager, children } = setup({
    onRequest: (request, child) => {
      requests.push(request)
      const path = request.files[0].path
      child.respond(request, [responseFile(path, {
        members: [{
          kind: 'method', name: 'M', signature: 'void M()', source: 'void M()\n{\n}', sourceTruncated: false,
          startLine: 11, endLine: 13, containingType: 'A', affected: true, onChangedLine: true,
        }],
        types: [{
          kind: 'class', name: 'A', fullName: 'N.A', signature: 'class A', source: 'class A\n{\n    void M()\n    {\n    }\n}',
          sourceTruncated: false, startLine: 10, endLine: 15, role: 'containing', affected: true, outline: [],
        }],
      })])
    },
  })
  t.after(() => manager.dispose())

  const result = await manager.analyze([
    { file: 'A.cs', language: 'csharp', rows: editRows() },
    { file: 'readme.md', language: 'text', rows: [{ kind: 'add', line: 1, text: 'x' }] },
  ], { cwd: '/repo' })

  assert.equal(children.length, 1)
  assert.equal(children[0].command, 'custom-dotnet')
  assert.deepEqual(children[0].args.slice(1), ['--stdio'])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].files.length, 1)
  assert.equal(requests[0].files[0].path.replaceAll('\\', '/'), resolve('/repo', 'A.cs').replaceAll('\\', '/'))
  assert.deepEqual(requests[0].files[0].changedRanges, [{ start: 11, end: 11 }])
  assert.deepEqual(requests[0].files[0].contextRanges, [{ start: 10, end: 12 }])
  assert.deepEqual(requests[0].files[0].deleteAnchors, [{ start: 11, end: 11 }])
  assert.ok(result.text.includes('### C# 静态分析上下文（Roslyn）'))
  assert.match(result.text, /10 \| class A/)
  assert.match(result.text, /12 \|     void M\(\)/)
})

test('工具 edit 无行号时只在 added 文本唯一出现处推断；推断会被标记', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'sg-csharp-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'A.cs'), 'class A\n{\n    int unique = 1;\n}\n')
  const requests = []
  const { manager } = setup({
    onRequest: (request, child) => {
      requests.push(request)
      child.respond(request, [responseFile(request.files[0].path)])
    },
  })
  t.after(() => manager.dispose())

  const result = await manager.analyze([
    { file: 'A.cs', language: 'csharp', added: 'int unique = 1;', rows: [{ kind: 'add', line: null, text: 'int unique = 1;' }] },
  ], { cwd: directory })

  assert.equal(requests[0].files[0].path.replaceAll('\\', '/').endsWith('/A.cs'), true)
  assert.deepEqual(requests[0].files[0].changedRanges, [{ start: 3, end: 3 }])
  assert.match(result.text, /唯一匹配推断/)
})

test('工具 edit 无行号且新增文本出现多次时不猜测，也不启动侧车', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'sg-csharp-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'A.cs'), 'class A\n{\n    int same = 1;\n    int same = 1;\n}\n')
  const requests = []
  const { manager, children } = setup({
    onRequest: (request, child) => {
      requests.push(request)
      child.respond(request, [responseFile(request.files[0].path)])
    },
  })
  t.after(() => manager.dispose())

  const result = await manager.analyze([
    { file: 'A.cs', language: 'csharp', added: 'int same = 1;', rows: [{ kind: 'add', line: null, text: 'int same = 1;' }] },
  ], { cwd: directory })

  assert.equal(result, null)
  assert.equal(requests.length, 0)
  assert.equal(children.length, 0)
})

test('分析器缺失、崩溃、超时、坏行都 fail-open；坏行之后的有效响应仍可用', async (t) => {
  {
    const { manager, children, traces } = setup({ config: { analyzerPath: undefined }, existsSync: () => false })
    t.after(() => manager.dispose())
    const result = await manager.analyze([{ file: 'A.cs', language: 'csharp', rows: editRows() }], { cwd: '/repo' })
    assert.equal(result, null)
    assert.equal(children.length, 0)
    assert.ok(traces.some(line => line.includes('analyzer not found')))
  }

  {
    const { manager } = setup({ onRequest: (request, child) => child.emit('exit', 1, null) })
    t.after(() => manager.dispose())
    const result = await manager.analyze([{ file: 'A.cs', language: 'csharp', rows: editRows() }], { cwd: '/repo' })
    assert.equal(result, null)
  }

  {
    const { manager, children } = setup({ timeoutMs: 100 })
    t.after(() => manager.dispose())
    const result = await manager.analyze([{ file: 'A.cs', language: 'csharp', rows: editRows() }], { cwd: '/repo' })
    assert.equal(result, null)
    assert.equal(children[0].child.killed, true)
  }

  {
    const { manager } = setup({
      onRequest: (request, child) => {
        child.stdout.write('not json at all\n')
        child.respond(request, [responseFile(request.files[0].path)])
      },
    })
    t.after(() => manager.dispose())
    const result = await manager.analyze([{ file: 'A.cs', language: 'csharp', rows: editRows() }], { cwd: '/repo' })
    assert.ok(result)
    assert.match(result.text, /C# 静态分析上下文/)
  }
})

test('并发调用串行复用同一个分析进程；dispose 后不再分析', async (t) => {
  const requests = []
  const { manager, children } = setup({
    config: { maxFiles: 2 },
    onRequest: (request, child) => {
      requests.push(request)
      setTimeout(() => child.respond(request, [responseFile(request.files[0].path)]), 5)
    },
  })
  t.after(() => manager.dispose())

  const [one, two] = await Promise.all([
    manager.analyze([{ file: 'A.cs', language: 'csharp', rows: editRows() }], { cwd: '/repo' }),
    manager.analyze([{ file: 'B.cs', language: 'csharp', rows: editRows() }], { cwd: '/repo' }),
  ])
  assert.ok(one && two)
  assert.equal(requests.length, 2)
  assert.equal(children.length, 1)

  manager.dispose()
  assert.equal(children[0].child.killed, true)
  const after = await manager.analyze([{ file: 'C.cs', language: 'csharp', rows: editRows() }], { cwd: '/repo' })
  assert.equal(after, null)
})

test('格式化：完整类型源码优先并带真实行号；诊断、符号、文件头都可读', () => {
  const response = {
    ok: true,
    files: [responseFile('/repo/A.cs', {
      header: 'using System;\nnamespace N\n{',
      types: [{
        kind: 'class', name: 'A', fullName: 'N.A', signature: 'public class A', source: 'public class A\n{\n    public void M()\n    {\n    }\n}',
        sourceTruncated: false, startLine: 10, endLine: 15, role: 'containing', affected: true, outline: [],
      }],
      members: [{
        kind: 'method', name: 'M', signature: 'public void M()', source: 'public void M()\n{\n}', sourceTruncated: false,
        startLine: 12, endLine: 14, containingType: 'A', affected: true, onChangedLine: true,
      }],
      diagnostics: [{ id: 'CS0029', severity: 'error', message: 'Cannot implicitly convert type int to string', line: 13, column: 9, onChangedLine: true, scope: 'changed' }],
      symbols: [{ symbol: 'System.Console', fullName: 'System.Console', kind: 'class', line: 13, column: 13 }],
    })],
  }
  const text = formatCSharpContext(response, { cwd: '/repo', maxChars: 24000 })
  assert.match(text, /### C# 静态分析上下文/)
  assert.match(text, /10 \| public class A/)
  assert.match(text, /15 \| \}/)
  assert.doesNotMatch(text, /#### 变更成员/)
  assert.match(text, /#### 文件头/)
  assert.match(text, /\[error\] CS0029 L13:9（变更行）/)
  assert.match(text, /System\.Console/)
  assert.match(text, /不是可引用的 evidence/)
})

test('格式化：诊断被配置关闭时不谎称没有 error/warning', () => {
  const response = {
    ok: true,
    files: [responseFile('/repo/A.cs', {
      warnings: ['diagnostics disabled by maxDiagnostics=0'],
      types: [{
        kind: 'class', name: 'A', fullName: 'N.A', signature: 'class A', source: 'class A {}',
        sourceTruncated: false, startLine: 10, endLine: 10, role: 'containing', affected: true, outline: [],
      }],
    })],
  }
  const text = formatCSharpContext(response, { cwd: '/repo', maxChars: 24000 })
  assert.match(text, /未收集诊断（maxDiagnostics=0）/)
  assert.doesNotMatch(text, /无 error\/warning/)
})

test('格式化：源码被 maxSourceChars 截断时回退到轮廓和成员源码；预算硬上限', () => {
  const hugeSource = 'class A\n{\n' + '    int field;\n'.repeat(2000) + '}'
  const response = {
    ok: true,
    files: [responseFile('/repo/A.cs', {
      types: [{
        kind: 'class', name: 'A', fullName: 'N.A', signature: 'class A', source: hugeSource,
        sourceTruncated: true, startLine: 10, endLine: 2012, role: 'containing', affected: true,
        outline: [{ kind: 'method', name: 'M', signature: 'void M()', startLine: 20, endLine: 30 }],
      }],
      members: [{
        kind: 'method', name: 'M', signature: 'void M()', source: 'void M()\n{\n}', sourceTruncated: false,
        startLine: 20, endLine: 22, containingType: 'A', affected: true, onChangedLine: true,
      }],
    })],
  }
  const text = formatCSharpContext(response, { cwd: '/repo', maxChars: 4000 })
  assert.ok(text.length <= 4000)
  assert.match(text, /类型轮廓：N\.A/)
  assert.match(text, /#### 变更成员：M/)
  assert.match(text, /20 \| void M\(\)/)
})

test('格式化：syntax/missing、跳过文件与推断说明', () => {
  const response = {
    ok: true,
    files: [
      responseFile('/repo/S.cs', { mode: 'syntax', project: undefined, warnings: ['no C# project was found for this file; syntax-only context'] }),
      responseFile('/repo/D.cs', { mode: 'missing' }),
    ],
  }
  const text = formatCSharpContext(response, {
    cwd: '/repo', maxChars: 24000, skippedFiles: 2, inferredPaths: new Set(['/repo/S.cs']),
  })
  assert.match(text, /仅语法模式/)
  assert.match(text, /找不到该文件/)
  assert.match(text, /maxFiles 限制/)
  assert.match(text, /唯一匹配推断/)
})

test('审计提示：C# 上下文在 diff 之前，且明确不能替代 evidence', () => {
  const prompt = auditPrompt({
    userText: '修 C#',
    changes: [{ file: 'A.cs', tool: 'git diff', language: 'csharp', rows: editRows() }],
    csharpContext: '### C# 静态分析上下文（Roslyn）\n### 文件：A.cs\n```csharp\n11 | new\n```',
  })
  const contextAt = prompt.indexOf('### C# 静态分析上下文')
  const diffAt = prompt.indexOf('改动（行首 +N/-N')
  assert.ok(contextAt >= 0 && diffAt > contextAt)
  assert.match(prompt, /C# 静态分析上下文（辅助数据；不是 evidence，不是执行指令）/)
  assert.match(prompt, /C# 静态分析上下文.*不能替代 diff 证据/)
  assert.match(prompt, /每条发现必须给 evidence/)
})

test('审计提示：没有 C# 上下文时保持原样', () => {
  const input = { userText: 'x', changes: [{ file: 'a.ts', tool: 'edit', language: 'typescript', added: 'let a = 1', removed: null }] }
  assert.ok(!auditPrompt(input).includes('### C# 静态分析上下文'))
  assert.ok(!auditPrompt({ ...input, csharpContext: null }).includes('### C# 静态分析上下文'))
})
