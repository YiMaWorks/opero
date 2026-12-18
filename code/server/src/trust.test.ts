// 跑：cd code/server && npm test。少确认：开了审核变「自动」；生产卡片多「同意，2 小时内同类不再问」，点了同类直接放行；
// 明显危险的照样问；收回 / 关掉 / 审核方式改回去都失效；员工自己开要主人本人确认
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-trust-'))
const db = await import('./db.ts')
await import('./api.ts')
const { callTool } = await import('./tools.ts')
const { match } = await import('./http.ts')
const { listMessages, sessionFor } = await import('./chat.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

db.put('employees', { id: 'e1', name: '错题', approval: 'ask', budget: -1 } as any)
db.put('dataSources', { id: 'ds1', name: 'shop-db', kind: 'MySQL', env: '生产', host: '127.0.0.1', port: 1, db: 'shop', user: 'u', writable: true, tables: [] } as any)
db.put('dataSources', { id: 'ds2', name: 'shop-db2', kind: 'MySQL', env: '生产', host: '127.0.0.1', port: 1, db: 'shop', user: 'u', writable: true, tables: [] } as any)
const run = { emp: 'e1', sid: sessionFor('e1').id, runId: 'r1' }
const emp = () => db.get('employees', 'e1') as any
async function api(method: string, p: string, body: any) {
  const url = new URL(`http://x${p}`)
  const m = match(method, url.pathname)!
  return (await m.r.h({ req: { headers: {}, socket: {} }, res: {}, url, params: m.params, body, sess: { verified: Date.now(), token: 't' } } as any)) as any
}
const cards = () => listMessages(run.sid).filter((m) => m.kind === 'card')
const wait = () => new Promise((ok) => setTimeout(ok, 50))
/** 让员工改库；要是弹了卡片就点 action；返回这次弹没弹卡片、卡片上有哪些按钮 */
async function write(ds: string, sql: string, action?: string) {
  const n = cards().length
  const p = callTool(run, 'db_query', { database: ds, sql })
  await wait()
  const c = cards()[n]
  if (c && action) await api('POST', `/api/messages/${c.id}/action`, { action })
  await p
  return c ? c.card!.actions.map((a) => a.id) : null
}

test('打开少确认：审核方式变「自动」', async () => {
  await api('PUT', '/api/employees/e1', { lessAsk: true })
  assert.equal(emp().lessAsk, true)
  assert.equal(emp().approval, 'auto')
})

test('生产库：卡片多「2 小时内同类不再问」，点了以后同一个库直接放行，别的库照样问', async () => {
  assert.deepEqual(await write('shop-db', "update t set a = 1 where id = 1", 'allow2h'), ['deny', 'allow2h', 'allow'])
  assert.equal(emp().trust.length, 1)
  assert.equal(emp().trust[0].key, 'ds:ds1')
  assert.equal(await write('shop-db', "update t set a = 2 where id = 2"), null, '同类不再问')
  assert.ok(await write('shop-db2', "update t set a = 2 where id = 2", 'deny'), '别的库照样问')
})

test('明显危险的照样问，而且没有「不再问」', async () => {
  assert.deepEqual(await write('shop-db', 'delete from t', 'deny'), ['deny', 'allow'])
})

test('收回以后又要问；审核方式改回去，少确认跟着关、放过的全收回', async () => {
  await api('POST', '/api/employees/e1/trust/revoke', { key: 'ds:ds1' })
  assert.ok(await write('shop-db', "update t set a = 3 where id = 3", 'allow2h'))
  assert.equal(await write('shop-db', "update t set a = 4 where id = 4"), null)
  await api('PUT', '/api/employees/e1', { approval: 'ask' })
  assert.equal(emp().lessAsk, false)
  assert.deepEqual(emp().trust, [])
  assert.deepEqual(await write('shop-db', "update t set a = 5 where id = 5", 'deny'), ['deny', 'allow'], '关着没有「不再问」')
})

test('员工自己开（less_confirm on）：要主人本人确认的危险卡', async () => {
  const n = cards().length
  const p = callTool(run, 'less_confirm', { action: 'on' })
  await wait()
  const c = cards()[n]
  assert.equal(c.card!.level, 'danger')
  assert.deepEqual(c.card!.actions.map((a) => a.id), ['deny', 'allow'])
  await api('POST', `/api/messages/${c.id}/action`, { action: 'allow' })
  assert.match(String((await p).text), /已打开/)
  assert.equal(emp().lessAsk, true)
  const st = JSON.parse(String((await callTool(run, 'less_confirm', { action: 'status' })).text))
  assert.equal(st.on, true)
})
