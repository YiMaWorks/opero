// 跑：cd code/server && npm test。项目提交人：自动提交用它、提交说明不带员工名字、写进仓库本地配置；清掉改回员工名字
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-author-'))
const ag = await import('./autogit.ts')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-author-repo-'))
after(() => { fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }) })
const g = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim()
g('init', '-q', '-b', 'main')
const emp = { id: 'e1', name: '小明' } as any

test('设了提交人：自动提交是它、说明里没有员工名字；本地配置也是它', async () => {
  const w = { id: 'w1', name: 'shop', dir, author: { name: 'Kevin', email: 'kevin@example.com' } } as any
  assert.ok((await ag.applyAuthor(w)).ok)
  assert.equal(g('config', '--local', 'user.name'), 'Kevin')
  assert.equal(g('config', '--local', 'user.email'), 'kevin@example.com')
  fs.writeFileSync(path.join(dir, 'a.txt'), '1')
  await ag.postSync(w, emp, { ok: true, stopped: false, ask: '加一个文件' })
  assert.equal(g('log', '-1', '--format=%an <%ae>|%cn'), 'Kevin <kevin@example.com>|Kevin')
  assert.ok(!g('log', '-1', '--format=%B').includes('小明'))
})

test('清掉：本地配置去掉，自动提交改回员工名字', async () => {
  const w = { id: 'w1', name: 'shop', dir } as any
  assert.ok((await ag.applyAuthor(w)).ok)
  assert.throws(() => g('config', '--local', 'user.name'))
  fs.writeFileSync(path.join(dir, 'b.txt'), '2')
  await ag.postSync(w, emp, { ok: true, stopped: false, ask: '再加一个' })
  assert.equal(g('log', '-1', '--format=%an'), '小明')
})
