import test from 'node:test'
import assert from 'node:assert/strict'
import { createEdgeSearch } from '../lib/edges.js'
import { falsify } from '../lib/falsify.js'

/** Build the snapshot a turn carries: relative path → utf8 bytes. */
const snapshot = (entries) => new Map(Object.entries(entries).map(([name, text]) => [name, Buffer.from(text, 'utf8')]))
const change = (file, added) => ({ file, tool: 'edit', language: 'javascript', added, removed: null })
const finding = (over = {}) => ({
  rule: 'binding', severity: 'major', file: 'src/worker.ts', line: 3, symbol: 'fd',
  why: '新增绑定 fd 未被使用', fix: '删除该绑定', ...over,
})

test('别的文件从这个模块导入了它 → 反驳成立（存在性证据）', () => {
  const edges = createEdgeSearch(snapshot({
    'src/worker.ts': 'export const fd = open()',
    'src/main.ts': "import { fd } from './worker'",
  }))
  const reason = edges.refute(finding(), change('src/worker.ts', 'export const fd = open()'))
  assert.equal(typeof reason, 'string')
  assert.match(reason, /src\/main\.ts/)
})

test('Python 的 from … import … 同样认（不依赖任何语法解析器）', () => {
  const edges = createEdgeSearch(snapshot({
    'pkg/worker.py': 'fd = open()',
    'pkg/main.py': 'from pkg.worker import fd',
  }))
  const reason = edges.refute(
    finding({ file: 'pkg/worker.py', symbol: 'fd' }),
    change('pkg/worker.py', 'fd = open()'),
  )
  assert.match(String(reason), /pkg\/main\.py/)
})

test('同名但不是导入边 → 弃权（宁可不判，也不误降级）', () => {
  const edges = createEdgeSearch(snapshot({
    'src/worker.ts': 'export const fd = open()',
    'src/other.ts': "const label = 'fd is a great name'",
  }))
  assert.equal(edges.refute(finding(), change('src/worker.ts', 'export const fd = open()')), null)
})

test('没有快照（非 Git 仓库 / 采集不可用）→ 弃权', () => {
  const edges = createEdgeSearch(undefined)
  assert.equal(edges.refute(finding(), change('src/worker.ts', 'export const fd = open()')), null)
})

test('只认“同一模块 + 同一符号”的边：名字相同、模块不同 → 弃权', () => {
  const edges = createEdgeSearch(snapshot({
    'src/worker.ts': 'export const fd = open()',
    'src/main.ts': "import { fd } from './other-module'",
  }))
  assert.equal(edges.refute(finding(), change('src/worker.ts', 'export const fd = open()')), null)
})

test('接入 falsify：跨文件边命中时降级，理由里带出处', () => {
  const edges = createEdgeSearch(snapshot({
    'src/worker.ts': 'export const fd = open()',
    'src/main.ts': "import { fd } from './worker'",
  }))
  const out = falsify([finding()], [change('src/worker.ts', 'export const fd = open()')], { refute: edges.refute })
  assert.equal(out[0].severity, 'minor')
  assert.match(out[0].why, /src\/main\.ts/)
  assert.equal(out[0].fix, '删除该绑定')
})

test('非 binding / 非“未使用”的 finding 不跨界裁决', () => {
  const edges = createEdgeSearch(snapshot({
    'src/worker.ts': 'export const fd = open()',
    'src/main.ts': "import { fd } from './worker'",
  }))
  assert.equal(edges.refute(finding({ rule: 'effect', why: 'fd 未关闭' }), change('src/worker.ts', 'export const fd = open()')), null)
})
