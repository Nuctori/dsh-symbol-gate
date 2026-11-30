import test from 'node:test'
import assert from 'node:assert/strict'
import { createSyntax } from '../lib/syntax.js'
import { falsify } from '../lib/falsify.js'

const change = (file, added) => ({ file, tool: 'edit', language: 'javascript', added, removed: null })
const finding = (over = {}) => ({
  rule: 'binding', severity: 'major', file: 'src/worker.ts', line: 3, symbol: 'fd',
  why: '新增绑定 fd 未被使用', fix: '删除该绑定', ...over,
})

test('T0.5 只数真正的标识符：注释与字符串里的同名不算引用', async () => {
  const syntax = createSyntax()
  await syntax.ready
  assert.equal(syntax.count('const fd = open()\n// fd 只是个说明\nconst label = "fd"', 'fd', 'ts'), 1)
  assert.equal(syntax.count('const fd = open()\nclose(fd)', 'fd', 'ts'), 2)
})

test('T0.5 语言不支持 / 文本为空时返回 null（弃权，不是猜 0）', async () => {
  const syntax = createSyntax()
  await syntax.ready
  assert.equal(syntax.count('whatever', 'whatever', 'weirdlang'), null)
  assert.equal(syntax.count('', 'fd', 'ts'), null)
})

test('语法树看见真实引用 → 反驳（降级），而不是放行', async () => {
  const syntax = createSyntax()
  await syntax.ready
  const out = falsify([finding()], [change('src/worker.ts', 'const fd = open()\nclose(fd)')], { refute: syntax.refute })
  assert.equal(out[0].severity, 'minor')
  assert.match(out[0].why, /被使用 2 次/)
})

test('T0 会被注释骗到、T0.5 拦得住：注释里的同名不再构成反驳', async () => {
  const syntax = createSyntax()
  await syntax.ready
  const changes = [change('src/worker.ts', 'const fd = open()\n// fd 待接 close')]
  assert.equal(falsify([finding()], changes)[0].severity, 'minor', 'T0 的字符串计数会误判（已知过度）')
  assert.equal(falsify([finding()], changes, { refute: syntax.refute })[0].severity, 'major', 'T0.5 判过之后压住下层')
})
