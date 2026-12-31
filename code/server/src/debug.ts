// 调试机（docs/调试机.md）：主人的 Mac 装桌面端接进 Opero，员工（在 Linux 上）通过 MCP 工具远程用它的手机 / 模拟器 / 浏览器。
//   Mac 端：POST /api/debug/hello 心跳（设备、两个开关、环境）→ GET /api/debug/poll 长轮询取任务 → POST /api/debug/tasks/:id/result 交结果
//   排队：一台设备同时一个员工；Chrome 每个员工一个窗口（最多 N 个）；忙就排队、马上告诉员工排第几；
//         员工 idleMin 分钟没动作算用完、让给下一个；轮到的 claimMin 分钟不来接就给下一个；同类有空的先给空的
//   开关（允许控制 / 允许编译）、「我要用」以 Mac 上为准，这里只照着办
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { cfg } from './config.ts'
import { get, kvGet, kvSet } from './db.ts'
import { emit } from './bus.ts'
import { audit, sessionFor } from './chat.ts'
import type { Device, Employee } from './types.ts'

export interface DebugDevice { id: string; kind: string; name: string; via?: string; os?: string; w?: number; h?: number; state?: string; slots?: number }
export interface Machine {
  id: string // 设备 id（/api/app/login 登记的那台）
  name: string
  allow: { control: boolean; build: boolean }
  ownerBusy: boolean
  devices: DebugDevice[]
  env: Record<string, unknown>
  load?: { cpu?: number; memFreeMb?: number; diskFreeGb?: number }
  version?: string
  seen: number
}
export interface DebugCfg { idleMin: number; claimMin: number; chromeMax: number }
const DEF_CFG: DebugCfg = { idleMin: 5, claimMin: 2, chromeMax: 3 }
export const config = (): DebugCfg => ({ ...DEF_CFG, ...kvGet<Partial<DebugCfg>>('debugCfg', {}) })
export function setConfig(p: Partial<DebugCfg>): DebugCfg {
  const c = config()
  const n = (v: unknown, d: number, lo: number, hi: number) => (v === undefined ? d : Math.max(lo, Math.min(hi, Math.round(Number(v) || d))))
  const next = { idleMin: n(p.idleMin, c.idleMin, 1, 120), claimMin: n(p.claimMin, c.claimMin, 1, 60), chromeMax: n(p.chromeMax, c.chromeMax, 1, 10) }
  kvSet('debugCfg', next)
  return next
}

const ONLINE_MS = 45_000
const machines = (): Record<string, Machine> => kvGet<Record<string, Machine>>('debugMachines', {})
export const listMachines = (): (Machine & { online: boolean })[] => Object.values(machines()).map((m) => ({ ...m, online: Date.now() - m.seen < ONLINE_MS })).sort((a, b) => b.seen - a.seen)
export const machine = (id: string) => listMachines().find((m) => m.id === id)
export const isOnline = (m?: Machine) => !!m && Date.now() - m.seen < ONLINE_MS

// ---------- 谁在用、谁在排队（在内存里：Opero 重启就清空，员工再要一次就行） ----------
/** session：这个员工的会话 id（Mac 上「打开聊天」用：/api/app/ticket 的 route chat/<session>） */
export interface Holder { emp: string; name: string; avatar: string; task: string; since: number; lastAct: number; card?: string; session?: string }
interface Waiter { emp: string; name: string; avatar: string; task: string; since: number; session?: string }
const holders = new Map<string, Holder>() // key = 机器|设备（Chrome：机器|browser:chrome|员工）
const queues = new Map<string, Waiter[]>() // key = 机器|设备
const offers = new Map<string, { emp: string; until: number }>() // 轮到了、等它来接
const key = (m: string, d: string) => `${m}|${d}`
const isChrome = (d: string) => d === 'browser:chrome'
/** 这个员工在这台机器上能直接用的 key（Chrome 每人一个） */
const holdKey = (m: string, d: string, emp: string) => (isChrome(d) ? `${key(m, d)}|${emp}` : key(m, d))

/** 有人在用 / 排队的变了：通知网页、Mac（下一次心跳会拿到） */
const changed = () => emit({ t: 'debug', queue: queueView() })

export interface QueueRow { machine: string; device: string; users: Holder[]; waiting: Waiter[]; offer?: { emp: string; until: number } }
export function queueView(machineId?: string): QueueRow[] {
  const rows = new Map<string, QueueRow>()
  const row = (k: string) => {
    const [m, d] = k.split('|')
    if (!rows.has(`${m}|${d}`)) rows.set(`${m}|${d}`, { machine: m, device: d, users: [], waiting: [] })
    return rows.get(`${m}|${d}`)!
  }
  for (const [k, h] of holders) row(k).users.push(h)
  for (const [k, q] of queues) if (q.length) row(k).waiting = q
  for (const [k, o] of offers) row(k).offer = o
  return [...rows.values()].filter((r) => !machineId || r.machine === machineId)
}
export const holderOf = (m: string, d: string, emp: string) => holders.get(holdKey(m, d, emp))
export const usedBy = (emp: string) => [...holders.entries()].filter(([, h]) => h.emp === emp).map(([k]) => { const [m, d] = k.split('|'); return { machine: m, device: d } })

// 轮到了怎么叫员工：runner.send（这里不直接引用 runner，免得绕圈；main 里接上）
export const hooks: { tell?: (emp: string, text: string) => void; cardStep?: (h: Holder, m: Machine, d: DebugDevice | undefined, step: Step) => void } = {}
export interface Step { op: string; label: string; ok: boolean; err?: string; img?: string; at: number }

export type UseResult = { ok: true; device: DebugDevice; machine: Machine; fresh: boolean } | { ok: false; error: string; queued?: number }

/** 员工要用一台设备：给了 / 排队（马上回位置，不等） */
export function use(emp: Employee, want: { machine?: string; device?: string; kind?: string; task?: string }): UseResult {
  const ms = listMachines()
  const m = want.machine ? ms.find((x) => x.id === want.machine || x.name === want.machine) : ms.find((x) => x.online) ?? ms[0]
  if (!m) return { ok: false, error: '还没有调试机：主人在 Mac 上装好 Opero 桌面端、登录、打开「允许员工控制」就有了' }
  if (!m.online) return { ok: false, error: `调试机「${m.name}」不在线（上次在线 ${ago(m.seen)}）。先做不需要设备的部分，它上线了 Opero 会告诉你` }
  if (!m.allow.control) return { ok: false, error: `主人没打开「${m.name}」的「允许员工控制」。这个只能主人在 Mac 上开，跟主人说一声` }
  if (m.ownerBusy) return { ok: false, error: `主人正在用「${m.name}」（点了「我要用」），先等等` }
  const task = String(want.task ?? '').trim().slice(0, 80) || '调试'
  // 挑设备：指定了就它；没指定按种类挑，优先自己已经拿着的、再空的、再关着的模拟器（要用时开）
  const all = m.devices.filter((d) => (!want.device || d.id === want.device || d.name === want.device) && (!want.kind || kindOk(d.kind, want.kind)))
  if (!all.length) return { ok: false, error: want.device ? `「${m.name}」上没有「${want.device}」（debug_status 看有哪些）` : `「${m.name}」上没有${want.kind ? `「${want.kind}」这类` : ''}设备` }
  const mine = all.find((d) => holderOf(m.id, d.id, emp.id)?.emp === emp.id)
  if (mine) { touch(m.id, mine.id, emp.id); return { ok: true, device: mine, machine: m, fresh: false } }
  const free = all.find((d) => d.state !== 'off' && isFree(m.id, d, emp.id)) ?? all.find((d) => isFree(m.id, d, emp.id))
  const me = { emp: emp.id, name: emp.name, avatar: emp.avatar || emp.name.slice(0, 1), task, since: Date.now(), session: sessionFor(emp.id).id }
  if (free) {
    holders.set(holdKey(m.id, free.id, emp.id), { ...me, lastAct: Date.now() })
    offers.delete(key(m.id, free.id))
    const q = queues.get(key(m.id, free.id))
    if (q) queues.set(key(m.id, free.id), q.filter((w) => w.emp !== emp.id))
    audit({ via: emp.name, action: 'debug.use', target: `${m.name} · ${free.name}`, level: '写', result: '成功', how: task })
    changed()
    return { ok: true, device: free, machine: m, fresh: true }
  }
  // 都忙：排在第一个候选的队里（指定了设备就那台）
  const d = all[0]
  const k = key(m.id, d.id)
  const q = queues.get(k) ?? []
  if (!q.some((w) => w.emp === emp.id)) q.push(me)
  queues.set(k, q)
  changed()
  const pos = q.findIndex((w) => w.emp === emp.id) + 1
  const h = [...holders.entries()].find(([hk]) => hk === k || hk.startsWith(k + '|'))?.[1]
  return { ok: false, queued: pos, error: `「${d.name}」${h ? `${h.name} 在用（在${h.task}）` : '有人在用'}，你排第 ${pos}${pos > 1 ? `，前面还有 ${pos - 1} 个` : ''}。先做别的，轮到你了 Opero 会叫你（叫了 ${config().claimMin} 分钟内来接）` }
}

export const kindOk = (k: string, want: string) => (want === 'android' ? k === 'android' || k === 'android-emulator' : want === 'ios' ? k === 'ios' || k === 'ios-simulator' : want === 'browser' ? k === 'chrome' || k === 'safari' : k === want)
function isFree(m: string, d: DebugDevice, emp: string): boolean {
  const k = key(m, d.id)
  const o = offers.get(k)
  if (o && o.emp !== emp && o.until > Date.now()) return false
  const q = queues.get(k) ?? []
  if (q.length && q[0].emp !== emp && !o) return false // 有人排在前面
  if (isChrome(d.id)) return [...holders.keys()].filter((hk) => hk.startsWith(k + '|')).length < Math.min(config().chromeMax, d.slots ?? config().chromeMax)
  return !holders.has(k)
}

/** 员工又动了一下：重新计没动作的时间 */
export function touch(m: string, d: string, emp: string) {
  const h = holders.get(holdKey(m, d, emp))
  if (h) h.lastAct = Date.now()
}

/** 放掉（员工用完 / 主人让它停 / 没动作太久）：轮到下一个 */
export function release(m: string, d: string, emp: string, why: string, by = '员工') {
  const k = holdKey(m, d, emp)
  const h = holders.get(k)
  if (!h) return false
  holders.delete(k)
  const mm = machine(m)
  audit({ via: by === '员工' ? h.name : by, action: 'debug.release', target: `${mm?.name ?? m} · ${d}`, level: '写', result: '成功', how: why })
  if (by !== '员工') hooks.tell?.(h.emp, `调试机「${mm?.name ?? m}」上的「${devName(m, d)}」${why}，你先别用了；还要用就再 debug_use 排队`)
  offerNext(m, d)
  changed()
  return true
}

/** 轮到下一个：叫它，claimMin 分钟不来接就再下一个 */
function offerNext(m: string, d: string) {
  const k = key(m, d)
  const q = queues.get(k) ?? []
  const next = q.shift()
  queues.set(k, q)
  if (!next) { offers.delete(k); return }
  const until = Date.now() + config().claimMin * 60_000
  offers.set(k, { emp: next.emp, until })
  hooks.tell?.(next.emp, `轮到你用调试机「${machine(m)?.name ?? m}」上的「${devName(m, d)}」了（你之前排队要${next.task}）。${config().claimMin} 分钟内用 debug_use 接着用，不来就给下一个`)
}
const devName = (m: string, d: string) => machine(m)?.devices.find((x) => x.id === d)?.name ?? d

/** 主人插队 / 移出 / 让正在用的停下 */
export function ownerQueue(act: 'front' | 'remove' | 'stop', m: string, d: string, emp: string): string {
  const k = key(m, d)
  const q = queues.get(k) ?? []
  if (act === 'stop') return release(m, d, emp, '主人让你先停下', '主人') ? '已经让它停下' : '它没在用这台'
  const i = q.findIndex((w) => w.emp === emp)
  if (i < 0) return '它没在排队'
  const [w] = q.splice(i, 1)
  if (act === 'front') q.unshift(w)
  else hooks.tell?.(w.emp, `主人把你从调试机「${devName(m, d)}」的队列里移出了，先别等这台`)
  queues.set(k, q)
  changed()
  return act === 'front' ? '已经插到最前' : '已经移出队列'
}

/** 每 30 秒：没动作太久的放掉；轮到了不来接的给下一个 */
export function sweep(now = Date.now()) {
  const idle = config().idleMin * 60_000
  for (const [k, h] of [...holders]) {
    if (now - h.lastAct < idle) continue
    const [m, d] = k.split('|')
    holders.delete(k)
    audit({ via: h.name, action: 'debug.release', target: `${machine(m)?.name ?? m} · ${d}`, level: '写', result: '成功', how: `${config().idleMin} 分钟没动作，自动让出` })
    hooks.tell?.(h.emp, `你 ${config().idleMin} 分钟没用调试机「${devName(m, d)}」，先让给别人了；还要用再 debug_use`)
    offerNext(m, d)
    changed()
  }
  for (const [k, o] of [...offers]) {
    if (o.until > now) continue
    offers.delete(k)
    const [m, d] = k.split('|')
    offerNext(m, d)
    changed()
  }
  // 机器掉线超过 2 分钟：在用的都放掉（等它上线再要）
  for (const [k, h] of [...holders]) {
    const m = machine(k.split('|')[0])
    if (m && now - m.seen > 120_000) { holders.delete(k); hooks.tell?.(h.emp, `调试机「${m.name}」掉线了，你在用的设备先放掉了；它上线了 Opero 会告诉你`); changed() }
  }
}
setInterval(() => { try { sweep() } catch (e) { console.warn('调试机排队出错：', (e as Error).message) } }, 30_000).unref()

// ---------- Mac 端：心跳 ----------
const wasOnline = new Set<string>()
export function hello(dev: Device, b: any): { ok: true; queue: QueueRow[]; cfg: DebugCfg } {
  const all = machines()
  const old = all[dev.id]
  const m: Machine = {
    id: dev.id, name: dev.name,
    allow: { control: !!b?.allow?.control, build: !!b?.allow?.build }, ownerBusy: !!b?.ownerBusy,
    devices: (Array.isArray(b?.devices) ? b.devices : []).slice(0, 40).map((d: any) => ({
      id: String(d.id ?? '').slice(0, 120), kind: String(d.kind ?? '').slice(0, 30), name: String(d.name ?? d.id ?? '').slice(0, 80),
      ...(d.via ? { via: String(d.via).slice(0, 20) } : {}), ...(d.os ? { os: String(d.os).slice(0, 20) } : {}), ...(d.w ? { w: Number(d.w) } : {}), ...(d.h ? { h: Number(d.h) } : {}),
      ...(d.state ? { state: String(d.state).slice(0, 20) } : {}), ...(d.slots ? { slots: Number(d.slots) } : {}),
    })).filter((d: DebugDevice) => d.id),
    env: typeof b?.env === 'object' && b.env ? b.env : {}, load: typeof b?.load === 'object' ? b.load : undefined, version: String(b?.version ?? '').slice(0, 20), seen: Date.now(),
  }
  kvSet('debugMachines', { ...all, [dev.id]: m })
  // 开关关了：在用的、排队的都放掉
  if (old && (old.allow.control && !m.allow.control)) for (const [k, h] of [...holders]) if (k.startsWith(dev.id + '|')) release(dev.id, k.split('|')[1], h.emp, '主人关了「允许员工控制」', '主人')
  if (!old || !isOnline(old) || !wasOnline.has(dev.id)) { wasOnline.add(dev.id); emit({ t: 'put', coll: 'debugMachines', item: { ...m, online: true } }) }
  return { ok: true, queue: queueView(dev.id), cfg: config() }
}

// ---------- 任务：员工的工具 → 排给 Mac → Mac 长轮询取走 → 交结果 ----------
export interface TaskResult { ok: boolean; text?: string; error?: string; code?: string; data?: any; images?: { name?: string; b64: string; w?: number; h?: number }[] }
interface Task { id: string; op: string; device?: string; emp?: { id: string; name: string; session?: string }; args: Record<string, unknown> }
const pending = new Map<string, Task[]>() // 机器 → 还没取走的
const cancels = new Map<string, string[]>()
const inflight = new Map<string, { machine: string; resolve: (r: TaskResult) => void; timer: ReturnType<typeof setTimeout>; log: string[]; gitCred?: string; secretCred?: string; onLog?: (text: string) => void }>()
const waiters = new Map<string, () => void>()

/** 交给 Mac 做一件事，等结果（超时就取消、回出错） */
/** gitCred：编译时 Mac 拉代码用哪个凭证（GET /api/debug/tasks/:id/git-cred 只在任务进行中给）；onLog：边跑边报的日志 */
/** secretCred：这个任务要用的别的凭证（TestFlight 的 App Store Connect 密钥、小程序的代码上传密钥），GET /api/debug/tasks/:id/secret 只在任务进行中给 */
export function run(machineId: string, op: string, args: Record<string, unknown>, o: { device?: string; emp?: Employee; timeoutMs?: number; gitCred?: string; secretCred?: string; onLog?: (text: string) => void } = {}): Promise<TaskResult> {
  const id = 'dt_' + crypto.randomBytes(8).toString('hex')
  const t: Task = { id, op, ...(o.device ? { device: o.device } : {}), ...(o.emp ? { emp: { id: o.emp.id, name: o.emp.name, session: sessionFor(o.emp.id).id } } : {}), args }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      inflight.delete(id)
      const q = pending.get(machineId)
      if (q) pending.set(machineId, q.filter((x) => x.id !== id))
      cancels.set(machineId, [...(cancels.get(machineId) ?? []), id])
      waiters.get(machineId)?.()
      resolve({ ok: false, error: `调试机 ${Math.round((o.timeoutMs ?? 60_000) / 1000)} 秒没回结果（可能网络断了或者那台在忙），这一步先算没做成`, code: 'TIMEOUT' })
    }, o.timeoutMs ?? 60_000)
    inflight.set(id, { machine: machineId, resolve, timer, log: [], gitCred: o.gitCred, secretCred: o.secretCred, onLog: o.onLog })
    pending.set(machineId, [...(pending.get(machineId) ?? []), t])
    waiters.get(machineId)?.()
  })
}
export function cancel(taskId: string) {
  const f = inflight.get(taskId)
  if (!f) return
  cancels.set(f.machine, [...(cancels.get(f.machine) ?? []), taskId])
  waiters.get(f.machine)?.()
}

/** Mac 端长轮询：有任务马上回，没有最多等 25 秒 */
export async function poll(machineId: string, maxMs = 25_000): Promise<{ tasks: Task[]; cancel?: string[] }> {
  const take = () => {
    const tasks = pending.get(machineId) ?? []
    const c = cancels.get(machineId) ?? []
    pending.delete(machineId)
    cancels.delete(machineId)
    return tasks.length || c.length ? { tasks, ...(c.length ? { cancel: c } : {}) } : null
  }
  const now = take()
  if (now) return now
  await new Promise<void>((res) => {
    const t = setTimeout(done, maxMs)
    function done() { clearTimeout(t); if (waiters.get(machineId) === done) waiters.delete(machineId); res() }
    waiters.get(machineId)?.() // 同一台只留一个在等的
    waiters.set(machineId, done)
  })
  return take() ?? { tasks: [] }
}

export function result(machineId: string, taskId: string, r: any): boolean {
  const f = inflight.get(taskId)
  if (!f || f.machine !== machineId) return false
  clearTimeout(f.timer)
  inflight.delete(taskId)
  const images = Array.isArray(r?.images) ? r.images.filter((x: any) => typeof x?.b64 === 'string').slice(0, 6) : undefined
  f.resolve({ ok: !!r?.ok, text: r?.text ? String(r.text).slice(0, 60_000) : undefined, error: r?.error ? String(r.error).slice(0, 2000) : undefined, code: r?.code ? String(r.code) : undefined, data: r?.data, images })
  return true
}
/** 编译这类长任务边跑边报的日志 */
export function log(machineId: string, taskId: string, text: string): boolean {
  const f = inflight.get(taskId)
  if (!f || f.machine !== machineId) return false
  f.log.push(text)
  if (f.log.length > 2000) f.log.splice(0, f.log.length - 2000)
  try { f.onLog?.(text) } catch { /* 看日志的出错不影响 */ }
  emit({ t: 'debugLog', task: taskId, text })
  return true
}
export const logOf = (taskId: string) => inflight.get(taskId)?.log.join('') ?? ''
/** 编译任务进行中：Mac 拉代码要的仓库凭证 id（任务结束就拿不到了） */
export const gitCredOf = (machineId: string, taskId: string) => { const f = inflight.get(taskId); return f && f.machine === machineId ? f.gitCred : undefined }
export const secretCredOf = (machineId: string, taskId: string) => { const f = inflight.get(taskId); return f && f.machine === machineId ? f.secretCred : undefined }

// ---------- 编译（docs/调试机.md 5.7）：一台同时只编一个，排着的按顺序来 ----------
const buildChain = new Map<string, Promise<unknown>>()
const buildWaiting = new Map<string, number>()
/** 挑一台能编的调试机：指定了就它；没指定挑在线、开了「允许编译」的 */
export function buildMachine(want?: string): Machine {
  const ms = listMachines()
  const m = want ? ms.find((x) => x.id === want || x.name === want) : ms.find((x) => x.online && x.allow.build) ?? ms.find((x) => x.online) ?? ms[0]
  if (!m) throw new Error('还没有调试机：主人在 Mac 上装好 Opero 桌面端、登录后才能在那上面编')
  if (!m.online) throw new Error(`调试机「${m.name}」不在线（上次在线 ${ago(m.seen)}），编不了：等它上线，或者把这个编译组件的「在哪编」改回流水线`)
  if (!m.allow.build) throw new Error(`主人没打开「${m.name}」的「允许员工在这台编译」（只能在 Mac 上开）`)
  return m
}
/** 排队编：前面有在编的就等它，step 报排第几 */
export async function buildQueued<T>(machineId: string, step: (msg: string) => void, fn: () => Promise<T>): Promise<T> {
  const before = buildChain.get(machineId) ?? Promise.resolve()
  const n = (buildWaiting.get(machineId) ?? 0) + 1
  buildWaiting.set(machineId, n)
  if (n > 1) step(`调试机上有 ${n - 1} 个编译在前面，排队等…`)
  const mine = before.catch(() => {}).then(fn)
  const tail = mine.catch(() => {}).finally(() => buildWaiting.set(machineId, Math.max(0, (buildWaiting.get(machineId) ?? 1) - 1)))
  buildChain.set(machineId, tail)
  return mine
}
/** 这台最近给这个项目编出来的包（员工 debug_device install build=true 直接装它，Mac 用本地那份） */
const lastBuilt = new Map<string, { files: { fileId: string; name: string; size?: number }[]; commit?: string; at: number }>()
export const noteBuilt = (machineId: string, ws: string, x: { files: { fileId: string; name: string; size?: number }[]; commit?: string }) => lastBuilt.set(`${machineId}|${ws}`, { ...x, at: Date.now() })
export const builtOf = (machineId: string, ws: string) => lastBuilt.get(`${machineId}|${ws}`)

// ---------- 文件：员工给的包（Opero → Mac）、Mac 交回的包 / 录屏（Mac → Opero） ----------
const DIR = path.join(cfg.data, 'debug-files')
fs.mkdirSync(DIR, { recursive: true })
const files = new Map<string, { path: string; name: string; size: number; at: number }>()
/** 登记一个给 Mac 下载的文件（GET /api/debug/files/:id） */
export function offerFile(p: string, name: string): string {
  const id = 'df_' + crypto.randomBytes(10).toString('hex')
  files.set(id, { path: p, name, size: fs.statSync(p).size, at: Date.now() })
  return id
}
export const fileOf = (id: string) => files.get(id)
/** Mac 分块交文件：offset 对得上才写，返回现在写到哪；写完给 fileId */
export function putChunk(machineId: string, taskId: string, name: string, offset: number, total: number, buf: Buffer): { next: number; fileId?: string } {
  if (!inflight.has(taskId) || inflight.get(taskId)!.machine !== machineId) throw new Error('这个任务已经结束了')
  const safe = path.basename(name).replace(/[^\w.@+-]/g, '_').slice(0, 120) || 'file'
  const p = path.join(DIR, `${taskId}-${safe}`)
  const have = fs.existsSync(p) ? fs.statSync(p).size : 0
  // 已经传完了（最后一块的回复丢了，Mac 重传）：再给一次 fileId
  if (total && have >= total) return { next: have, fileId: doneFiles.get(p) ?? offerFile(p, safe) }
  if (offset !== have) return { next: have }
  if (have + buf.length > 2 * 1024 ** 3) throw new Error('文件太大（最多 2 GB）')
  fs.appendFileSync(p, buf)
  const next = have + buf.length
  if (total && next >= total) { const id = offerFile(p, safe); doneFiles.set(p, id); return { next, fileId: id } }
  return { next }
}
const doneFiles = new Map<string, string>()
/** 清掉 3 天前的临时文件 */
export function prune(now = Date.now()) {
  for (const [id, f] of files) if (now - f.at > 3 * 86400_000) { files.delete(id); if (f.path.startsWith(DIR)) fs.rmSync(f.path, { force: true }) }
}
setInterval(prune, 3600_000).unref()

export function ago(t: number) {
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`
}
export const deviceOf = (m: Machine, id: string) => m.devices.find((d) => d.id === id)

