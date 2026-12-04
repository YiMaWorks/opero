// 跑：cd code/server && npm test。通知中心：等级 → 发到哪、不重复、恢复、免打扰、追着响、推不到就改发、按项目分渠道
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-notify-'))
const { db, put, del, kvSet } = await import('./db.ts')
const { setSecret } = await import('./vault.ts')
const bus = await import('./bus.ts')
const hub = await import('./notifyhub.ts')

// 一个假的 Webhook 渠道：收到的都记下来
const got: { title: string; level: string }[] = []
let srv: http.Server
let url = ''
before(async () => {
  srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', (d) => (b += d))
    req.on('end', () => { got.push(JSON.parse(b)); res.end('{}') })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  srv.unref()
  url = `http://127.0.0.1:${(srv.address() as any).port}/hook`
})
after(() => { srv.close(); fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }) })

function addChannel(id: string, extra: Record<string, unknown> = {}) {
  put('credentials', { id: `cr-${id}`, name: id, group: '消息渠道', kind: 'Webhook', env: '生产', scope: '', usedBy: [], updated: Date.now(), user: '' } as any)
  setSecret(`cr-${id}`, url)
  put('notifiers', { id, kind: 'webhook', name: id, enabled: true, cred: `cr-${id}`, ...extra } as any)
}
const lastPush = () => (db.prepare('SELECT id, data FROM push ORDER BY id DESC LIMIT 1').get() as { id: number; data: string } | undefined)
const waitFor = async (fn: () => boolean) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)) }
// 上一个测试发出去的渠道请求可能还在路上：等一会儿再清
const reset = async () => { await new Promise((r) => setTimeout(r, 200)); db.exec('DELETE FROM notify_keys; DELETE FROM notify_alarms; DELETE FROM push;'); got.length = 0 }

test('第一次用：旧的「发哪些」换成等级设置（all 接所有等级，decide / error 接严重和重要）', () => {
  addChannel('old-all', { events: ['all'] })
  addChannel('old-err', { events: ['error'] })
  const c = hub.config()
  assert.deepEqual(c.ways.low.channels, ['old-all'])
  assert.deepEqual(c.ways.high.channels.sort(), ['old-all', 'old-err'])
  del('notifiers', 'old-all'); del('notifiers', 'old-err')
  kvSet('notifyCfg', null)
})

test('按等级发：App 推送 + 这个等级勾的渠道；渠道结果回写到记录', async () => {
  await reset()
  addChannel('ch1')
  hub.channelAdded('ch1')
  put('devices', { id: 'd1', name: '我的手机', platform: 'android', tokenHash: 'x', enabled: true, paired: 1 } as any)
  const e = hub.notify({ type: 'release.failed', key: 'rel:a', title: '发布失败：商城 → 生产', route: 'workspace/w1' })
  assert.equal(e.level, 'high')
  const p = JSON.parse(lastPush()!.data)
  assert.equal(p.kind, 'info')
  assert.equal(p.scene, 'release')
  await waitFor(() => got.length > 0)
  assert.equal(got[0].title, '发布失败：商城 → 生产')
  await waitFor(() => hub._test.getEvent(e.id)!.results.some((r) => r.ok))
  assert.equal(hub._test.getEvent(e.id)!.status, 'sent')
  // 「一般」默认只推 App，不发渠道
  got.length = 0
  hub.notify({ type: 'budget.near', key: 'b1', title: '预算快用完了' })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(got.length, 0)
})

test('同一件事 N 分钟内不重复；恢复只在发过时才发，发完重新计时', async () => {
  await reset()
  assert.equal(hub.notify({ type: 'release.failed', key: 'k1', title: 'a' }).status, 'sent')
  const again = hub.notify({ type: 'release.failed', key: 'k1', title: 'a' })
  assert.equal(again.status, 'skipped')
  assert.equal(again.reason, 'repeat')
  assert.equal(hub.notify({ type: 'release.failed', key: 'never', title: 'x', recover: true }).reason, 'not_notified')
  assert.equal(hub.notify({ type: 'release.failed', key: 'k1', title: '恢复了', recover: true }).status, 'sent')
  assert.equal(hub.notify({ type: 'release.failed', key: 'k1', title: 'a' }).status, 'sent', '恢复以后再出问题马上提醒')
})

test('没登记的类型：自动登记、待确认，等级先用来源给的；确认前不会比来源低', async () => {
  await reset()
  const e = hub.notify({ type: 'plugin.something', level: 'critical', title: '新东西' })
  assert.equal(e.level, 'critical')
  const t = hub.typeOf('plugin.something')!
  assert.equal(t.pending, true)
  hub.setType('plugin.something', { level: 'low' })
  assert.equal(hub.typeOf('plugin.something')!.pending, false)
  assert.equal(hub.notify({ type: 'plugin.something', level: 'critical', title: '再来', key: 'p2' }).level, 'low', '主人改过就按主人的')
})

test('严重的追着响：到点再推（第 N 次）、到次数停；「我知道了」同一件事全停并推 clear', async () => {
  await reset()
  const e = hub.notify({ type: 'issue.new', level: 'critical', key: 'issue:i1', title: '支付回调全失败' })
  assert.ok(e.alarm)
  assert.equal(JSON.parse(lastPush()!.data).kind, 'alarm')
  hub.tickAlarms(Date.now() + 6 * 60_000)
  const p2 = JSON.parse(lastPush()!.data)
  assert.match(p2.title, /第 2 次提醒/)
  assert.equal(p2.alarm, e.alarm)
  assert.ok(hub.ackAlarm(e.alarm!, '手机上点了「我知道了」'))
  const p3 = JSON.parse(lastPush()!.data)
  assert.equal(p3.kind, 'clear')
  assert.equal(hub.listAlarms(true).length, 0)
  // 恢复也会停
  const e2 = hub.notify({ type: 'issue.new', level: 'critical', key: 'issue:i2', title: 'b' })
  hub.notify({ type: 'issue.new', key: 'issue:i2', title: 'b 好了', recover: true })
  assert.equal(hub.listAlarms(true).some((a) => a.id === e2.alarm), false)
})

test('免打扰：不够等级的不发外部渠道，App 照推、标静音；严重照发', async () => {
  await reset()
  const h = new Date().getHours()
  const pad = (x: number) => `${String((x + 24) % 24).padStart(2, '0')}:00`
  hub.saveConfig({ quiet: { on: true, from: pad(h - 1), to: pad(h + 1), pass: 'critical' } })
  const e = hub.notify({ type: 'release.failed', key: 'q1', title: '夜里发布失败' })
  assert.equal(e.quiet, true)
  assert.equal(JSON.parse(lastPush()!.data).quiet, true)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(got.length, 0)
  hub.notify({ type: 'issue.new', level: 'critical', key: 'q2', title: '夜里出大事' })
  await waitFor(() => got.length > 0)
  assert.equal(got[0].title, '夜里出大事')
  hub.saveConfig({ quiet: { on: false, from: '22:00', to: '08:00', pass: 'critical' } })
})

test('推不到就改发：没装 App 时，等你决定马上发到外部渠道（即使这个等级没勾那个渠道）', async () => {
  await reset()
  del('devices', 'd1')
  addChannel('ch2')
  const e = hub.notify({ type: 'emp.decide', key: 'msg:m1', title: '安澜', body: '要你确认：重启生产' })
  await waitFor(() => got.some((x) => x.title === '安澜') && got.length >= 2)
  const ev = hub._test.getEvent(e.id)!
  assert.ok(ev.results.some((r) => r.way === 'app' && r.ok === false))
  assert.ok(ev.results.some((r) => r.way === 'fallback' && r.id === 'ch2'))
})

test('渠道只接某些项目：别的项目的提醒不发给它', async () => {
  await reset()
  put('notifiers', { ...(await import('./db.ts')).get<any>('notifiers', 'ch1'), projects: ['w-shop'] })
  del('notifiers', 'ch2')
  hub.notify({ type: 'release.failed', key: 'p-a', title: '别的项目', project: 'w-other' })
  hub.notify({ type: 'release.failed', key: 'p-b', title: '商城项目', project: 'w-shop' })
  await waitFor(() => got.length > 0)
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(got.map((x) => x.title), ['商城项目'])
})

test('手机取走的推送记下时间（推不到就改发看它）', async () => {
  await reset()
  const id = bus.push({ kind: 'info', title: 'x' })
  assert.equal(bus.gotAt(id), null)
  bus.markGot([id])
  assert.ok(bus.gotAt(id))
})
