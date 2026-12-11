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

test('先查：在查 → 员工 checked 带原因和建议 → 回到待处理；环境按登记的日志 / 服务器', () => {
  put('servers', { id: 's9', name: 'aws-prod', env: '生产' } as any)
  put('workspaces', { id: 'w3', name: 'pay', logWatch: { on: true, logs: [{ id: 'lg1', server: 's9', kind: 'file', path: '/x.log', env: '生产' }], rules: [], levelRule: true, ignores: [] } } as any)
  const r = is.recordLog({ key: 'log:w3:x', title: 'Duplicate entry', severity: 'mid', server: 's9', workspace: 'w3', log: 'lg1', sample: 'x', count: 1 })
  assert.equal(is.envOf(r.issue), '生产')
  assert.equal(is.envOf(is.report(emp, { title: '某个问题', kind: 'bug', workspace: 'w1', server: 's9' }).issue), '生产')
  is.markChecking(r.issue.id, 'e1')
  assert.equal(get<any>('issues', r.issue.id).status, 'checking')
  const back = is.update({ id: 'e1', name: '小明' } as any, { id: r.issue.id, status: 'checked', cause: '唯一键冲突：重复同步', note: '建议加幂等判断' })
  assert.equal(back.status, 'new')
  assert.equal(back.cause, '唯一键冲突：重复同步')
  assert.match(back.note ?? '', /^查过了：建议加幂等判断/)
})

test('同一个错误、网址 / 路径不一样：算同一个；以前记成好几条的能合起来（处理过的不动）', async () => {
  const { fingerprint } = await import('./logparse.ts')
  const a = '2026-12-10 01:02:03 ERROR 1 --- [http-nio-8081-exec-2768] m.a.ExternalService : Illegal character in path at index 45: https://x.com/api/a b?id=1'
  const b = '2026-12-10 02:00:00 ERROR 1 --- [http-nio-8081-exec-12] m.a.ExternalService : Illegal character in path at index 51: https://x.com/api/other thing'
  assert.equal(fingerprint(a), fingerprint(b))
  assert.notEqual(fingerprint(a), fingerprint('ERROR 1 --- [main] m.a.Other : boom'))
  const mk = (id: string, st: string, sample: string, n: number) => put('issues', { id, title: 't', key: `log:w9:old-${id}`, severity: 'mid', status: st, count: n, first: n, last: n, workspace: 'w9', sample, log: 'l' } as any)
  mk('d1', 'new', a, 3); mk('d2', 'new', b, 2); mk('d3', 'fixed', a, 1); mk('d4', 'new', 'ERROR other thing', 1)
  assert.equal(is.mergeDupes(), 2, 'd1、d2 并进处理过的 d3')
  assert.equal(get<any>('issues', 'd1'), undefined)
  const keep = get<any>('issues', 'd3')
  assert.equal(keep.count, 6)
  assert.equal(keep.status, 'fixed')
  assert.ok(get<any>('issues', 'd4'), '别的问题不动')
})
