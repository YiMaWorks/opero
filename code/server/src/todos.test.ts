// 跑：cd code/server && npm test。项目的「待处理」：员工记（各种类别、同项目同 key 合并）、不用修的不回来、以后再说、一次处理好几条
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-todos-'))
const { put, get } = await import('./db.ts')
const is = await import('./issues.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))
put('workspaces', { id: 'w1', name: 'shop' } as any)
put('workspaces', { id: 'w2', name: 'crm' } as any)
const emp = { id: 'e1', name: '小明', workspace: 'w1' } as any

test('记下来：类别和说明留着；同项目同 key 合并计数，别的项目同名不算', () => {
  const a = is.report(emp, { title: '订单列表分页错位', kind: 'bug', detail: 'list.tsx 第 40 行', workspace: 'w1', severity: 'high' })
  assert.ok(a.isNew)
  assert.equal(a.issue.kind, 'bug')
  assert.equal(a.issue.detail, 'list.tsx 第 40 行')
  assert.equal(is.report(emp, { title: '订单列表分页错位', kind: 'bug', workspace: 'w1' }).issue.count, 2)
  assert.ok(is.report(emp, { title: '订单列表分页错位', kind: 'bug', workspace: 'w2' }).isNew, '别的项目是另一条')
  assert.equal(is.list({ workspace: 'w1', kind: 'bug' }).length, 1)
})

test('不用修：同样的再记也不回来；修好的再出现回到待处理', () => {
  const x = is.report(emp, { title: '日志太多', kind: 'idea', workspace: 'w1' }).issue
  is.act(x.id, 'drop', { by: '主人', note: '不打算改' })
  const y = is.report(emp, { title: '日志太多', kind: 'idea', workspace: 'w1' }).issue
  assert.equal(y.status, 'ignored')
  const z = is.report(emp, { title: '登录偶尔 500', kind: 'bug', workspace: 'w1' }).issue
  is.act(z.id, 'fixed', { by: '小明' })
  assert.equal(is.report(emp, { title: '登录偶尔 500', kind: 'bug', workspace: 'w1' }).issue.status, 'new')
})

test('以后再说：有到期时间；一次处理好几条', () => {
  const a = is.report(emp, { title: 'A', kind: 'todo', workspace: 'w1' }).issue
  const b = is.report(emp, { title: 'B', kind: 'decide', workspace: 'w1' }).issue
  is.act(a.id, 'later', { by: '主人', days: 30 })
  const la = get<any>('issues', a.id)
  assert.equal(la.status, 'later')
  assert.ok(la.ignoreUntil > Date.now() + 29 * 86400_000)
  const r = is.batch([a.id, b.id], 'drop', { by: '主人' })
  assert.equal(r.done, 2)
  assert.equal(get<any>('issues', b.id).status, 'ignored')
  assert.throws(() => is.batch([], 'drop', { by: '主人' }), /没选中/)
})
