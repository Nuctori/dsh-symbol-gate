import test from 'node:test'
import assert from 'node:assert/strict'
import { falsify, refutationOf } from '../lib/falsify.js'

const change = (file, added, removed = null) => ({ file, tool: 'edit', language: 'javascript', added, removed })
const finding = (over = {}) => ({
  rule: 'binding',
  severity: 'major',
  file: 'src/worker.ts',
  line: 3,
  symbol: 'fd',
  why: '新增绑定 fd 未被使用',
  fix: '删除该绑定',
  ...over,
})

test('判官称符号未被使用，但同一份改动里又用到了它 → 降级而非放行', () => {
  const changes = [change('src/worker.ts', 'const fd = open()\nwrite(fd, "x")')]
  const out = falsify([finding()], changes)
  assert.equal(out.length, 1)
  assert.equal(out[0].severity, 'minor')
  assert.match(out[0].why, /已降级/)
  assert.match(out[0].why, /出现 2 次/)
  assert.equal(out[0].fix, '删除该绑定', '只降级，不改写判官的修法')
})

test('符号只出现在声明处 → 不动它，仍按 blocker/major 处理', () => {
  const changes = [change('src/worker.ts', 'const fd = open()')]
  const out = falsify([finding()], changes)
  assert.equal(out[0].severity, 'major')
  assert.doesNotMatch(out[0].why, /已降级/)
})

test('finding 指向的路径不在本轮改动里 → 降级（判官编了位置）', () => {
  const changes = [change('src/worker.ts', 'const fd = open()')]
  const out = falsify([finding({ file: 'src/invented.ts' })], changes)
  assert.equal(out[0].severity, 'minor')
  assert.match(out[0].why, /不在本轮改动里/)
})

test('非 binding 规则、或理由不是「未使用」时不做证据裁决', () => {
  const changes = [change('src/worker.ts', 'const fd = open()\nwrite(fd, "x")')]
  const out = falsify([finding({ rule: 'effect', why: 'fd 未关闭' })], changes)
  assert.equal(out[0].severity, 'major')
  assert.equal(out[0].why, 'fd 未关闭')
})

test('只降级、不升级、不增删条目', () => {
  const changes = [change('src/worker.ts', 'const fd = open()\nwrite(fd)')]
  const minor = finding({ severity: 'minor' })
  const out = falsify([minor, finding()], changes)
  assert.equal(out.length, 2)
  assert.equal(out[0].severity, 'minor')
  assert.equal(out[1].severity, 'minor')
})

test('refutationOf 对不可判定的情形返回 null（弃权而不是猜）', () => {
  const changes = [change('src/worker.ts', 'const fd = open()')]
  assert.equal(refutationOf(finding({ symbol: '' }), changes), null)
  assert.equal(refutationOf(finding({ file: '' }), changes), null)
})

test('provider 接缝：缺失时行为不变（T0.5/T1 未装即弃权）', () => {
  const changes = [change('src/worker.ts', 'const fd = open()')]
  const out = falsify([finding({ symbol: 'open' })], changes, { refute: undefined })
  assert.equal(out[0].severity, 'major')
})

test('provider 接缝：给出反驳理由时按同一规则降级', () => {
  const changes = [change('src/worker.ts', 'const fd = open()')]
  const out = falsify([finding({ symbol: 'open' })], changes, {
    refute: (f) => (f.symbol === 'open' ? '编译器解析到该符号有 2 处引用' : null),
  })
  assert.equal(out[0].severity, 'minor')
  assert.match(out[0].why, /编译器解析到该符号有 2 处引用/)
})

test('provider 抛错时弃权，绝不因为验证器失败而丢掉 finding', () => {
  const changes = [change('src/worker.ts', 'const fd = open()')]
  const out = falsify([finding({ symbol: 'open' })], changes, {
    refute: () => { throw new Error('index exploded') },
  })
  assert.equal(out[0].severity, 'major')
})
