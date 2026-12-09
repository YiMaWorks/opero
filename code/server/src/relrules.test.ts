// 跑：cd code/server && npm test。发布的护栏：必须选分支、分支限制（生产默认只能项目分支）、冻结窗口、只发别处验证过的包
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-relrules-'))
const { put } = await import('./db.ts')
const rel = await import('./releases.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

put('servers', { id: 's1', name: 'uat机', env: '测试', dirs: [{ path: '/opt/app', mode: 'deploy' }] } as any)
put('servers', { id: 's2', name: 'prod机', env: '生产', dirs: [{ path: '/opt/app', mode: 'deploy' }] } as any)
const uat = { id: 'd1', name: 'uat', servers: ['s1'], dir: '/opt/app', command: 'true' } as any
const prod = { id: 'd2', name: 'prod', servers: ['s2'], dir: '/opt/app', command: 'true' } as any
const w = { id: 'w1', name: 'shop', repo: 'https://example.invalid/x.git', branch: 'develop', deploys: [uat, prod] } as any

test('分支：生产没设 = 只能项目分支；测试不限；设了按设的（* 通配）', () => {
  assert.deepEqual(rel.branchRule(w, prod), ['develop'])
  assert.equal(rel.branchRule(w, uat), null)
  assert.ok(rel.branchAllowed(w, uat, 'feature_pay'))
  assert.ok(!rel.branchAllowed(w, prod, 'feature_pay'))
  const lim = { ...uat, branches: ['feature_*'] }
  assert.ok(rel.branchAllowed(w, lim, 'feature_store'))
  assert.ok(!rel.branchAllowed(w, lim, 'master'))
})

test('冻结窗口：在里面才算', () => {
  const now = Date.now()
  const d = { ...uat, freeze: [{ from: now - 1000, to: now + 60_000, note: '开卖' }, { from: now + 3600_000, to: now + 7200_000 }] }
  assert.equal(rel.frozen(d)?.note, '开卖')
  assert.equal(rel.frozen(d, now + 120_000), undefined)
  assert.match(rel.freezeText(d.freeze[0]), /开卖/)
})

test('发布要先过护栏：没选分支、分支不许、冻结、只发验证过的', () => {
  assert.throws(() => rel.start(w, 'd1', { by: 't' }), /发哪个分支/)
  assert.throws(() => rel.start(w, 'd1', { by: 't', branch: 'a;rm -rf' }), /分支名不对/)
  assert.throws(() => rel.start(w, 'd2', { by: 't', branch: 'feature_pay' }), /不能发分支/)
  const now = Date.now()
  const wf = { ...w, deploys: [{ ...uat, freeze: [{ from: now - 1000, to: now + 60_000 }] }, prod] }
  assert.throws(() => rel.start(wf, 'd1', { by: 't', branch: 'develop' }), (e: any) => e.frozen === true)
  const wp = { ...w, deploys: [uat, { ...prod, promoteFrom: 'd1' }] }
  assert.throws(() => rel.start(wp, 'd2', { by: 't', branch: 'develop' }), /验证过的包/)
})

test('from：目标名 = 它现在线上那一份；不编译的目标没有包可用', () => {
  put('releases', { id: 'rl1', ws: 'w1', target: 'd1', targetName: 'uat', build: '后台', version: '1.0', sha: 'abc1234', status: 'success', steps: [], by: 't', started: 1, art: true } as any)
  put('releases', { id: 'rl2', ws: 'w1', target: 'd1', targetName: 'uat', build: '后台', version: '1.1', sha: 'def5678', status: 'success', steps: [], by: 't', started: 2, art: true } as any)
  assert.equal(rel.resolveFrom(w, prod, 'uat').id, 'rl2')
  assert.equal(rel.resolveFrom(w, prod, 'rl1').id, 'rl1')
  assert.throws(() => rel.resolveFrom(w, prod, 'nope'), /from 写发布编号/)
  assert.throws(() => rel.start(w, 'd2', { by: 't', from: rel.resolveFrom(w, prod, 'uat') }), /不编译/)
})
