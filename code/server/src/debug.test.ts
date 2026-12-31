// 跑：cd code/server && npm test。调试机（docs/调试机.md）：Mac 端心跳 / 长轮询 / 交结果；员工要设备、忙就排队、轮到了叫它；
// 截图作为图片交给员工、聊天里一张调试卡片；没动作太久自动让出；主人关开关 / 掉线；文件分块上传、Range 下载
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-debug-'))
const db = await import('./db.ts')
await import('./api.ts')
const { callTool } = await import('./tools.ts')
const debug = await import('./debug.ts')
const { match } = await import('./http.ts')
const { listMessages, sessionFor } = await import('./chat.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

db.put('employees', { id: 'e1', name: '安澜', avatar: '安', approval: 'auto', budget: -1 } as any)
db.put('employees', { id: 'e2', name: '承泽', avatar: '承', approval: 'auto', budget: -1 } as any)
db.put('devices', { id: 'mac1', name: '我的 MacBook', platform: 'macos', tokenHash: 'x', enabled: true, paired: Date.now() } as any)
const told: { emp: string; text: string }[] = []
debug.hooks.tell = (emp, text) => { told.push({ emp, text }) }
const r1 = { emp: 'e1', sid: sessionFor('e1').id, runId: 'r1' }
const r2 = { emp: 'e2', sid: sessionFor('e2').id, runId: 'r2' }
const text = (r: any) => String(r.text ?? '')

/** Mac 端调接口（设备令牌） */
async function mac(method: string, p: string, body?: any, raw?: Buffer, headers: Record<string, string> = {}) {
  const url = new URL(`http://x${p}`)
  const m = match(method, url.pathname)!
  // 回的是文件流时（下载）：用真的流接住，读完再回
  const res: any = new PassThrough()
  res.headers = {}
  res.writeHead = (code: number, h: any) => { res.code = code; res.headers = h }
  res.setHeader = () => {}
  const r = await m.r.h({ req: { headers }, res, url, params: m.params, body, raw, device: { id: 'mac1' } } as any)
  if (r !== undefined) return r
  const chunks: Buffer[] = []
  for await (const b of res) chunks.push(b)
  res.body = Buffer.concat(chunks)
  return res
}
const hello = (over: any = {}) => mac('POST', '/api/debug/hello', {
  allow: { control: true, build: false }, ownerBusy: false, version: '1.0.0',
  devices: [{ id: 'adb:PX7', kind: 'android', name: 'Pixel 7', via: 'usb', os: '14', w: 1080, h: 2400, state: 'online' }, { id: 'avd:API34', kind: 'android-emulator', name: 'API34', state: 'off' }, { id: 'browser:chrome', kind: 'chrome', name: 'Chrome', slots: 3 }],
  ...over,
})
/** Mac 端：取一个任务，按 op 回结果 */
async function serve(answer: (t: any) => any) {
  const p = await mac('GET', '/api/debug/poll')
  for (const t of p.tasks) await mac('POST', `/api/debug/tasks/${t.id}/result`, answer(t))
  return p.tasks
}
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')

test('心跳：登记成调试机，在线；状态里看得到设备', async () => {
  const r = await hello()
  assert.equal(r.ok, true)
  const s = text(await callTool(r1, 'debug_status', {}))
  assert.match(s, /Pixel 7/)
  assert.match(s, /1080×2400/)
  assert.match(s, /"online": true/)
})

test('要设备：第一个给，第二个排队并马上告诉位置；用的人操作有截图、聊天里一张调试卡片', async () => {
  assert.match(text(await callTool(r1, 'debug_use', { device: 'Pixel 7', task: '测第二关闪退' })), /给你了.*Pixel 7.*1080×2400/)
  const q = await callTool(r2, 'debug_use', { device: 'Pixel 7', task: '测拍照' })
  assert.equal(q.isError, true)
  assert.match(text(q), /安澜 在用（在测第二关闪退），你排第 1/)
  // 安澜点一下：Mac 收到 tap，回结果带截图
  const p = callTool(r1, 'debug_device', { action: 'tap', x: 612, y: 1180 })
  const tasks = await serve((t) => ({ ok: true, text: '点了', images: [{ name: 's.jpg', b64: JPG, w: 1080, h: 2400 }] }))
  assert.equal(tasks[0].op, 'tap')
  assert.deepEqual(tasks[0].args, { x: 612, y: 1180 })
  assert.equal(tasks[0].emp.name, '安澜')
  const res = await p
  assert.equal(res.images?.[0].mimeType, 'image/jpeg', '截图作为图片交给员工')
  assert.match(text(res), /原始分辨率 1080×2400/)
  const card = listMessages(r1.sid).filter((m) => m.kind === 'card' && m.card?.type === 'debug').pop()!
  assert.equal(card.card!.data.deviceName, 'Pixel 7')
  assert.equal(card.card!.data.steps[0].label, '点 (612, 1180)')
  assert.match(card.card!.data.steps[0].img, /^api\/files\//)
  // 再一步：同一张卡片加一步；崩溃标出来
  const p2 = callTool(r1, 'debug_device', { action: 'logs', package: 'com.demo.game' })
  await serve(() => ({ ok: true, text: '12 行', data: { crash: 'java.lang.NullPointerException\n at LevelLoader.loadAssets(LevelLoader.java:88)' } }))
  await p2
  const c2 = listMessages(r1.sid).filter((m) => m.kind === 'card' && m.card?.type === 'debug')
  assert.equal(c2.length, 1, '还是那一张')
  assert.equal(c2[0].card!.data.steps.length, 2)
  assert.equal(c2[0].card!.data.crashes, 1)
})

test('放掉：排队的轮到了被叫，来接就给它；别人这时要不到', async () => {
  told.length = 0
  assert.match(text(await callTool(r1, 'debug_release', {})), /放掉了 1 台/)
  assert.ok(told.some((x) => x.emp === 'e2' && /轮到你用调试机/.test(x.text)), '叫了承泽')
  db.put('employees', { id: 'e3', name: '一鸣', avatar: '一', approval: 'auto', budget: -1 } as any)
  const r3 = { emp: 'e3', sid: sessionFor('e3').id, runId: 'r3' }
  assert.equal((await callTool(r3, 'debug_use', { device: 'Pixel 7', task: 'x' })).isError, true, '留给轮到的承泽')
  assert.match(text(await callTool(r2, 'debug_use', { device: 'Pixel 7', task: '测拍照' })), /给你了/)
})

test('没动作太久自动让出；轮到了不来接给下一个', async () => {
  told.length = 0
  const q = debug.queueView().find((x) => x.device === 'adb:PX7')!
  assert.equal(q.users[0].emp, 'e2')
  await callTool(r1, 'debug_use', { device: 'Pixel 7', task: '再测一次' }) // 安澜排队
  debug.sweep(Date.now() + 6 * 60_000) // 6 分钟后：承泽没动作
  assert.ok(told.some((x) => x.emp === 'e2' && /没用调试机/.test(x.text)))
  assert.ok(told.some((x) => x.emp === 'e1' && /轮到你/.test(x.text)))
  debug.sweep(Date.now() + 9 * 60_000) // 安澜 2 分钟没来接
  assert.equal(debug.queueView().find((x) => x.device === 'adb:PX7')?.offer, undefined)
})

test('Chrome 每人一个窗口，同时几个人都能用', async () => {
  const p1 = callTool(r1, 'debug_browser', { action: 'open', url: 'http://192.168.1.20:5173/', task: '下单页' })
  const p2 = callTool(r2, 'debug_browser', { action: 'open', url: 'http://192.168.1.20:5173/', task: '登录页' })
  await new Promise((ok) => setTimeout(ok, 20))
  const tasks = await serve(() => ({ ok: true, text: '打开了' }))
  assert.equal(tasks.length, 2)
  assert.deepEqual(tasks.map((t: any) => t.op), ['browser.open', 'browser.open'])
  assert.equal((await p1).isError, undefined)
  assert.equal((await p2).isError, undefined)
  assert.equal(debug.queueView().find((x) => x.device === 'browser:chrome')!.users.length, 2)
})

test('主人关了「允许员工控制」：在用的放掉、要不到；掉线：说不在线、上次多久前', async () => {
  told.length = 0
  await hello({ allow: { control: false, build: false } })
  assert.equal(debug.queueView().filter((x) => x.machine === 'mac1').reduce((n, x) => n + x.users.length, 0), 0)
  assert.ok(told.length > 0, '告诉在用的员工')
  assert.match(text(await callTool(r1, 'debug_use', { task: 'x' })), /没打开「我的 MacBook」的「允许员工控制」/)
  await hello()
  const all = db.kvGet<any>('debugMachines', {})
  db.kvSet('debugMachines', { ...all, mac1: { ...all.mac1, seen: Date.now() - 3 * 3600_000 } })
  assert.match(text(await callTool(r1, 'debug_use', { task: 'x' })), /不在线（上次在线 3 小时前）/)
  await hello()
})

test('超时：Mac 一直不回，工具回出错、任务取消', async () => {
  const p = debug.run('mac1', 'screenshot', {}, { timeoutMs: 50 })
  const r = await p
  assert.equal(r.ok, false)
  assert.equal(r.code, 'TIMEOUT')
  const polled = await mac('GET', '/api/debug/poll')
  assert.ok(polled.cancel?.length, '告诉 Mac 取消')
})

test('文件：Mac 分块交、断了从 offset 续；Opero 给的包 Range 下载', async () => {
  const p = debug.run('mac1', 'record', { sec: 3 }, { timeoutMs: 5000 })
  const t = (await mac('GET', '/api/debug/poll')).tasks[0]
  const a = await mac('PUT', `/api/debug/tasks/${t.id}/file?name=r.mp4&offset=0&total=6`, undefined, Buffer.from('abc'))
  assert.equal(a.next, 3)
  const dup = await mac('PUT', `/api/debug/tasks/${t.id}/file?name=r.mp4&offset=0&total=6`, undefined, Buffer.from('abc'))
  assert.equal(dup.next, 3, 'offset 对不上不写，告诉它写到哪了')
  const b = await mac('PUT', `/api/debug/tasks/${t.id}/file?name=r.mp4&offset=3&total=6`, undefined, Buffer.from('def'))
  assert.ok(b.fileId)
  await mac('POST', `/api/debug/tasks/${t.id}/result`, { ok: true, data: { files: [b.fileId] } })
  assert.equal((await p).ok, true)
  // Range 下载
  const res = await mac('GET', `/api/debug/files/${b.fileId}`, undefined, undefined, { range: 'bytes=2-' })
  assert.equal(res.code, 206)
  assert.equal(res.headers['Content-Range'], 'bytes 2-5/6')
  assert.equal(res.body.toString(), 'cdef')
})

test('任务和排队里带员工的会话 id（Mac 上「打开聊天」用）', async () => {
  await hello()
  const p = callTool(r1, 'debug_device', { action: 'screenshot', device: 'Pixel 7', task: '看看' })
  const t = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(t.emp.session, r1.sid)
  const q = (await hello()).queue.find((x: any) => x.device === 'adb:PX7')
  assert.equal(q.users[0].session, r1.sid)
  await mac('POST', `/api/debug/tasks/${t.id}/result`, { ok: true, images: [{ b64: JPG, w: 1080, h: 2400 }] })
  await p
})

test('在调试机上编：排队 → Mac 拿临时仓库账号 → 日志 → 交包 → 产物进目录；接着能直接装刚编的包；没开「允许编译」编不了', async () => {
  const build = await import('./build.ts')
  db.put('credentials', { id: 'cr1', name: '仓库令牌', group: '代码仓库', kind: 'Codeup', env: '生产', user: 'bot' } as any)
  const { setSecret } = await import('./vault.ts')
  setSecret('cr1', 'tok-123')
  const w = { id: 'w1', name: '小游戏', repo: 'https://codeup.aliyun.com/x/game.git', branch: 'main', credential: 'cr1' } as any
  db.put('workspaces', w)
  db.put('employees', { id: 'e1', name: '安澜', avatar: '安', approval: 'auto', budget: -1, workspace: 'w1' } as any)
  const comp = { id: 'game', name: '游戏', kind: 'custom', provider: 'local', where: 'debug', debug: { tool: 'unity', method: 'BuildScript.BuildAndroid' } } as any
  await hello({ allow: { control: true, build: false } })
  await assert.rejects(build.run(w, comp, 'rid-x', 'abc123', () => {}), /没打开「我的 MacBook」的「允许员工在这台编译」/)
  await hello({ allow: { control: true, build: true } })
  const steps: string[] = []
  const p = build.run(w, comp, 'rid1', 'abc123', (m) => steps.push(m))
  await new Promise((ok) => setTimeout(ok, 20))
  const t = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(t.op, 'build')
  assert.equal(t.args.kind, 'unity')
  assert.equal(t.args.method, 'BuildScript.BuildAndroid')
  assert.equal(t.args.commit, 'abc123')
  assert.equal(t.args.project, 'w1')
  assert.equal(t.args.out, '**/*.apk')
  const cred = await mac('GET', `/api/debug/tasks/${t.id}/git-cred`)
  assert.deepEqual(cred, { username: 'bot', password: 'tok-123' })
  await mac('POST', `/api/debug/tasks/${t.id}/log`, undefined, Buffer.from('Building Player…\nDone 100%\n'))
  const up = await mac('PUT', `/api/debug/tasks/${t.id}/file?name=game.apk&offset=0&total=4`, undefined, Buffer.from('APK!'))
  await mac('POST', `/api/debug/tasks/${t.id}/result`, { ok: true, data: { files: [{ fileId: up.fileId, name: 'game.apk', size: 4 }], commit: 'abc1234567' } })
  const out = await p
  assert.ok(out.files.includes('game.apk'))
  assert.equal(fs.readFileSync(path.join(out.dir, 'game.apk'), 'utf8'), 'APK!')
  assert.equal(out.commit, 'abc1234567')
  assert.ok(steps.some((x) => /调试机「我的 MacBook」上编/.test(x)))
  // 任务结束：再要仓库账号拿不到
  await assert.rejects(mac('GET', `/api/debug/tasks/${t.id}/git-cred`), /没有仓库账号/)
  // 装刚编的包：用的是 Mac 自己交回来的那个 fileId（Mac 用本地那份，不再下载）
  const r1w = { emp: 'e1', sid: sessionFor('e1').id, runId: 'r1w' }
  const ip = callTool(r1w, 'debug_device', { action: 'install', built: true, device: 'Pixel 7', task: '装新包' })
  const it = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(it.op, 'install')
  assert.equal(it.args.fileId, up.fileId)
  await mac('POST', `/api/debug/tasks/${it.id}/result`, { ok: true, text: '装好了' })
  assert.match(text(await ip), /装好了/)
})

test('最后一块的回复丢了、Mac 重传：再给一次 fileId；录屏交回来的视频放进聊天', async () => {
  await hello()
  await callTool(r1, 'debug_release', {}) // 上一条测试安澜还拿着 Pixel 7
  const p = callTool(r2, 'debug_device', { action: 'record', sec: 3, device: 'Pixel 7', task: '录一段' })
  const t = (await mac('GET', '/api/debug/poll')).tasks[0]
  const a = await mac('PUT', `/api/debug/tasks/${t.id}/file?name=rec.mp4&offset=0&total=3`, undefined, Buffer.from('mp4'))
  const again = await mac('PUT', `/api/debug/tasks/${t.id}/file?name=rec.mp4&offset=0&total=3`, undefined, Buffer.from('mp4'))
  assert.equal(again.fileId, a.fileId, '重传拿到同一个 fileId')
  await mac('POST', `/api/debug/tasks/${t.id}/result`, { ok: true, text: '录好了', data: { files: [{ fileId: a.fileId, name: 'rec.mp4' }] } })
  assert.match(text(await p), /rec\.mp4 已经放进聊天/)
  const f = listMessages(r2.sid).filter((m) => m.kind === 'file').pop()
  assert.equal(f?.file?.name, 'rec.mp4')
})

/** 主人点卡片 / 调主人的接口 */
async function owner(method: string, p: string, body?: any) {
  const url = new URL(`http://x${p}`)
  const m = match(method, url.pathname)!
  const res: any = new PassThrough()
  res.headers = {}
  res.writeHead = (code: number, h: any) => { res.code = code; res.headers = h }
  res.setHeader = () => {}
  const end = res.end.bind(res)
  res.end = (b?: Buffer) => { res.sent = b; end(b) }
  const r = await m.r.h({ req: { headers: {}, socket: {} }, res, url, params: m.params, body, sess: { verified: Date.now(), token: 't' } } as any)
  return r ?? res
}

test('第二期：iPhone 装包 / TestFlight 拿临时凭证 / 小程序预览码发到聊天；第三期：ESP32 烧固件；主人远程看画面', async () => {
  await callTool(r1, 'debug_release', {}); await callTool(r2, 'debug_release', {})
  await hello({ allow: { control: true, build: true }, devices: [
    { id: 'adb:PX7', kind: 'android', name: 'Pixel 7', w: 1080, h: 2400, state: 'online' },
    { id: 'ios:00008', kind: 'ios', name: 'iPhone 15', w: 1179, h: 2556, state: 'online' },
    { id: 'serial:/dev/cu.usbserial-1', kind: 'serial', name: 'ESP32-S3', state: 'online' },
  ] })
  // iPhone：platform=ios 挑 iOS 设备
  const pi = callTool(r1, 'debug_device', { action: 'screenshot', platform: 'ios', task: '看 iOS' })
  const ti = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(ti.device, 'ios:00008')
  await mac('POST', `/api/debug/tasks/${ti.id}/result`, { ok: true, images: [{ b64: JPG, w: 1179, h: 2556 }] })
  assert.match(text(await pi), /1179×2556/)
  // TestFlight：要主人点同意；Mac 在任务进行中拿到 App Store Connect 密钥
  const { setSecret } = await import('./vault.ts')
  db.put('credentials', { id: 'asc1', name: 'ASC', group: '签名证书', kind: 'App Store Connect API Key', env: '生产', aiAllowed: true } as any)
  setSecret('asc1', JSON.stringify({ type: 'asc', p8: '-----BEGIN PRIVATE KEY-----x', keyId: 'K1', issuerId: 'I1', keystore: '', storePass: '', alias: '' }))
  db.put('employees', { ...db.get('employees', 'e1'), creds: ['asc1', 'mp1'] } as any)
  const runner = await import('./runner.ts')
  const home = runner.empHome(db.get('employees', 'e1') as any); fs.mkdirSync(home, { recursive: true })
  const ipa = path.join(home, 'a.ipa'); fs.writeFileSync(ipa, 'IPA')
  const tfp = callTool(r1, 'debug_testflight', { credential: 'ASC', path: ipa, note: '1.0 (3)' })
  await new Promise((ok) => setTimeout(ok, 30))
  const card = listMessages(r1.sid).filter((m) => m.kind === 'card' && m.card?.type === 'confirm').pop()!
  assert.match(String(card.card!.data.title), /TestFlight/)
  await owner('POST', `/api/messages/${card.id}/action`, { action: 'allow' })
  await new Promise((ok) => setTimeout(ok, 30))
  const tt = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(tt.op, 'testflight.upload')
  const sec = await mac('GET', `/api/debug/tasks/${tt.id}/secret`)
  assert.deepEqual(sec, { kind: 'asc', p8: '-----BEGIN PRIVATE KEY-----x', keyId: 'K1', issuerId: 'I1' })
  await mac('POST', `/api/debug/tasks/${tt.id}/result`, { ok: true, text: '传好了' })
  assert.match(text(await tfp), /传好了/)
  await assert.rejects(mac('GET', `/api/debug/tasks/${tt.id}/secret`), /没有要用的凭证/)
  // 小程序预览：二维码给员工，也发到聊天
  db.put('credentials', { id: 'mp1', name: '记账小程序', group: '其它', kind: '微信小程序', env: '生产', aiAllowed: true, meta: { appid: 'wx123' } } as any)
  setSecret('mp1', JSON.stringify({ appSecret: 's', uploadKey: 'KEY' }))
  const mp = callTool({ ...r1, runId: 'r1mp' }, 'debug_miniprogram', { action: 'preview', credential: '记账小程序' })
  await new Promise((ok) => setTimeout(ok, 30))
  const tm = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(tm.op, 'miniprogram.preview')
  assert.equal(tm.args.appid, 'wx123')
  assert.deepEqual(await mac('GET', `/api/debug/tasks/${tm.id}/secret`), { kind: 'miniprogram', appid: 'wx123', uploadKey: 'KEY' })
  await mac('POST', `/api/debug/tasks/${tm.id}/result`, { ok: true, text: '扫码预览', images: [{ b64: JPG }] })
  const mr = await mp
  assert.equal(mr.images?.[0].mimeType, 'image/png')
  assert.equal(listMessages(r1.sid).filter((m) => m.kind === 'file').pop()?.file?.name, '小程序预览.png')
  // ESP32 烧固件：串口当设备排队，固件从员工的工作目录
  const bin = path.join(home, 'fw.bin'); fs.writeFileSync(bin, 'BIN')
  const fp = callTool(r1, 'debug_hw', { action: 'flash', path: bin, chip: 'esp32s3', task: '烧新固件' })
  await new Promise((ok) => setTimeout(ok, 30))
  const tf = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(tf.op, 'esp.flash')
  assert.equal(tf.device, 'serial:/dev/cu.usbserial-1')
  assert.equal(tf.args.port, '/dev/cu.usbserial-1')
  assert.equal(tf.args.chip, 'esp32s3')
  assert.equal(tf.args.offset, '0x0')
  assert.ok(debug.fileOf(tf.args.fileId))
  await mac('POST', `/api/debug/tasks/${tf.id}/result`, { ok: true, text: '烧好了' })
  assert.match(text(await fp), /烧好了/)
  // 主人远程看画面
  const sp = owner('GET', `/api/debug/machines/mac1/shot?device=adb:PX7`)
  await new Promise((ok) => setTimeout(ok, 30))
  const ts = (await mac('GET', '/api/debug/poll')).tasks[0]
  assert.equal(ts.op, 'screenshot')
  assert.equal(ts.args.owner, true)
  await mac('POST', `/api/debug/tasks/${ts.id}/result`, { ok: true, images: [{ b64: JPG, w: 1080, h: 2400 }] })
  const shot = await sp
  assert.equal(shot.headers['Content-Type'], 'image/jpeg')
})
