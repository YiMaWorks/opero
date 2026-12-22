// 通知中心：所有要提醒主人的地方都调 notify()，不要直接调 bus.push() 或 notify.ts 的 send()。
//   类型（CATALOG，主人能改等级）→ 等级（严重 / 重要 / 一般 / 提示）→ 发到哪（App 推送 + 外部渠道，按等级勾）
//   少打扰：同一件事 N 分钟内不重复；恢复只在之前发过时才发；免打扰时段只有够等级的才发外部渠道（App 照推、静音）
//   严重的追着响：没人点「我知道了」、没恢复，隔几分钟再推，到次数停；确认 / 恢复 / 网页上停 → 推一条 clear 收掉
//   推不到就改发：严重和等你决定推到手机 N 分钟没被取走（或没装 App），改发到外部渠道
//   每次调用记一条（notify_events）：发没发、没发的原因、每个渠道的结果
// 说明见 docs/通知.md。
import { all, db, kvGet, kvSet } from './db.ts'
import { emit, gotAt, push } from './bus.ts'
// notify.ts 连着 egress / agents / chat：静态引用会在启动时绕成一圈（chat 也引用这里），发的时候再加载
import type * as channels from './notify.ts'
const send = (n: channels.Notifier, m: channels.Msg, done: (error?: string) => void) => { void import('./notify.ts').then((x) => x.deliver(n, m, done)).catch((e) => done((e as Error).message)) }
import { cfg as appCfg } from './config.ts'
import type { Device, Workspace } from './types.ts'

export type Level = 'critical' | 'high' | 'normal' | 'low'
export const LEVELS: Level[] = ['critical', 'high', 'normal', 'low']
const RANK: Record<Level, number> = { low: 0, normal: 1, high: 2, critical: 3 }
export const LEVEL_ZH: Record<Level, string> = { critical: '严重', high: '重要', normal: '一般', low: '提示' }
const LEVEL_ALIAS: Record<string, Level> = {
  critical: 'critical', fatal: 'critical', 严重: 'critical',
  high: 'high', error: 'high', danger: 'high', 重要: 'high', 错误: 'high',
  normal: 'normal', warn: 'normal', warning: 'normal', mid: 'normal', 一般: 'normal', 警告: 'normal',
  low: 'low', info: 'low', 提示: 'low', 轻微: 'low',
}
export const levelOf = (x: unknown): Level | undefined => LEVEL_ALIAS[String(x ?? '').trim().toLowerCase()] ?? LEVEL_ALIAS[String(x ?? '').trim()]

// ---------- 手机场景：每个场景的声音 / 震动 / 横幅 / 锁屏，后台统一设，手机照着建通知渠道 ----------
export type Scene = 'decide' | 'emp' | 'release' | 'log' | 'account' | 'inbox' | 'system'
export interface SceneCfg { sound: 'default' | 'loud' | 'silent'; vibrate: 'none' | 'short' | 'long'; banner: boolean; lock: 'show' | 'private' | 'hide' }
export const SCENES: { code: Scene; name: string; def: SceneCfg }[] = [
  { code: 'decide', name: '等你决定', def: { sound: 'default', vibrate: 'short', banner: true, lock: 'show' } },
  { code: 'emp', name: '员工消息', def: { sound: 'default', vibrate: 'short', banner: true, lock: 'show' } },
  { code: 'release', name: '发布和代码', def: { sound: 'default', vibrate: 'short', banner: true, lock: 'show' } },
  { code: 'log', name: '线上问题和日志', def: { sound: 'default', vibrate: 'long', banner: true, lock: 'show' } },
  { code: 'account', name: '账号安全', def: { sound: 'default', vibrate: 'short', banner: true, lock: 'private' } },
  { code: 'inbox', name: '收件箱', def: { sound: 'default', vibrate: 'none', banner: false, lock: 'private' } },
  { code: 'system', name: '系统', def: { sound: 'default', vibrate: 'none', banner: false, lock: 'show' } },
]

// ---------- 消息类型：加新的提醒就在这里加一行，给个默认等级（auto = 跟随调用方给的等级） ----------
export interface TypeDef { code: string; name: string; scene: Scene; level: Level | 'auto'; desc: string }
export const CATALOG: TypeDef[] = [
  { code: 'emp.decide', name: '员工等你决定', scene: 'decide', level: 'high', desc: '确认、提问、要权限 / 凭证的卡片' },
  { code: 'emp.reply', name: '员工回复', scene: 'emp', level: 'low', desc: '员工的提醒设成「全部」时，它说的每句话' },
  { code: 'emp.error', name: '员工出错', scene: 'emp', level: 'high', desc: '执行器退出、没登录、用量到上限' },
  { code: 'emp.notify', name: '员工主动提醒', scene: 'emp', level: 'auto', desc: '员工自己发的提醒（最高到「重要」）' },
  { code: 'release.failed', name: '发布失败', scene: 'release', level: 'high', desc: '' },
  { code: 'workspace.clone', name: '项目拉代码失败', scene: 'release', level: 'high', desc: '接入项目、换分支时拉不下来' },
  { code: 'issue.new', name: '线上新问题', scene: 'log', level: 'auto', desc: '员工巡检 / 日志扫描发现的新问题，等级跟问题走' },
  { code: 'issue.reopen', name: '修好的问题又出现', scene: 'log', level: 'auto', desc: '' },
  { code: 'budget.near', name: '预算快用完', scene: 'system', level: 'normal', desc: '' },
  { code: 'security.recovery', name: '用恢复码登录', scene: 'account', level: 'high', desc: '不是你的话马上改密码' },
  { code: 'inbox.need', name: '收件箱有要你看的', scene: 'inbox', level: 'normal', desc: '' },
  { code: 'notify.test', name: '测试', scene: 'system', level: 'auto', desc: '「发一条测试」' },
]

// ---------- 设置（kv notifyCfg） ----------
export interface NotifyCfg {
  /** 每个等级发到哪：App 推送、哪些外部渠道（渠道 id） */
  ways: Record<Level, { app: boolean; channels: string[] }>
  /** 主人改过的等级 / 自动登记的类型（pending = 待确认） */
  types: Record<string, { level: Level | 'auto'; pending?: boolean; name?: string; scene?: Scene }>
  /** 同一件事多少分钟内不重复 */
  repeatMin: number
  /** 免打扰：时段内只有 ≥ pass 的发外部渠道；App 照推、标静音 */
  quiet: { on: boolean; from: string; to: string; pass: Level }
  /** 严重的追着响 */
  alarm: { on: boolean; everyMin: number; max: number }
  /** 推不到就改发 */
  fallback: { on: boolean; afterMin: number }
  scenes: Partial<Record<Scene, SceneCfg>>
  /** 场景设置的版本：手机比对，不一样就重新取 */
  sceneV: number
}

const DEF: NotifyCfg = {
  ways: { critical: { app: true, channels: [] }, high: { app: true, channels: [] }, normal: { app: true, channels: [] }, low: { app: true, channels: [] } },
  types: {}, repeatMin: 10,
  quiet: { on: false, from: '22:00', to: '08:00', pass: 'critical' },
  alarm: { on: true, everyMin: 5, max: 6 },
  fallback: { on: true, afterMin: 3 },
  scenes: {}, sceneV: 1,
}

export function config(): NotifyCfg {
  const c = kvGet<NotifyCfg | null>('notifyCfg', null)
  if (c) return { ...DEF, ...c, ways: { ...DEF.ways, ...c.ways }, quiet: { ...DEF.quiet, ...c.quiet }, alarm: { ...DEF.alarm, ...c.alarm }, fallback: { ...DEF.fallback, ...c.fallback } }
  // 第一次：从旧的「每个渠道发哪些」换过来——all 的接所有等级，decide / error 的接严重和重要
  const next: NotifyCfg = structuredClone(DEF)
  for (const n of all<channels.Notifier>('notifiers')) {
    const ev = n.events ?? ['decide', 'error']
    for (const l of LEVELS) if (ev.includes('all') || ((l === 'critical' || l === 'high') && (ev.includes('decide') || ev.includes('error')))) next.ways[l].channels.push(n.id)
  }
  kvSet('notifyCfg', next)
  return next
}

export function saveConfig(patch: Partial<NotifyCfg>): NotifyCfg {
  const cur = config()
  const next: NotifyCfg = { ...cur }
  if (patch.ways) for (const l of LEVELS) if (patch.ways[l]) next.ways = { ...next.ways, [l]: { app: patch.ways[l].app !== false, channels: [...new Set((patch.ways[l].channels ?? []).map(String))] } }
  if (patch.repeatMin !== undefined) next.repeatMin = Math.max(0, Math.min(1440, Math.round(Number(patch.repeatMin) || 0)))
  if (patch.quiet) {
    const t = (x: unknown, d: string) => (/^\d{1,2}:\d{2}$/.test(String(x)) ? String(x).padStart(5, '0') : d)
    next.quiet = { on: !!patch.quiet.on, from: t(patch.quiet.from, cur.quiet.from), to: t(patch.quiet.to, cur.quiet.to), pass: levelOf(patch.quiet.pass) ?? cur.quiet.pass }
  }
  if (patch.alarm) next.alarm = { on: !!patch.alarm.on, everyMin: Math.max(1, Math.min(120, Math.round(Number(patch.alarm.everyMin) || cur.alarm.everyMin))), max: Math.max(1, Math.min(50, Math.round(Number(patch.alarm.max) || cur.alarm.max))) }
  if (patch.fallback) next.fallback = { on: !!patch.fallback.on, afterMin: Math.max(1, Math.min(120, Math.round(Number(patch.fallback.afterMin) || cur.fallback.afterMin))) }
  if (patch.scenes) {
    next.scenes = { ...cur.scenes }
    for (const s of SCENES) {
      const v = patch.scenes[s.code]
      if (!v) continue
      next.scenes[s.code] = {
        sound: (['default', 'loud', 'silent'] as const).includes(v.sound) ? v.sound : s.def.sound,
        vibrate: (['none', 'short', 'long'] as const).includes(v.vibrate) ? v.vibrate : s.def.vibrate,
        banner: v.banner !== false,
        lock: (['show', 'private', 'hide'] as const).includes(v.lock) ? v.lock : s.def.lock,
      }
    }
    next.sceneV = cur.sceneV + 1
  }
  kvSet('notifyCfg', next)
  emit({ t: 'notify' })
  return next
}

/** 新加的外部渠道默认接严重和重要；删掉的从各等级去掉 */
export function channelAdded(id: string, levels: Level[] = ['critical', 'high']) {
  const c = config()
  saveConfig({ ways: Object.fromEntries(LEVELS.map((l) => [l, levels.includes(l) ? { ...c.ways[l], channels: [...c.ways[l].channels, id] } : c.ways[l]])) as NotifyCfg['ways'] })
}
export function channelRemoved(id: string) {
  const c = config()
  const ways = Object.fromEntries(LEVELS.map((l) => [l, { ...c.ways[l], channels: c.ways[l].channels.filter((x) => x !== id) }])) as NotifyCfg['ways']
  saveConfig({ ways })
}

/** 类型的现在的设置（主人改过的优先；没登记的返回 undefined） */
export function typeOf(code: string): (TypeDef & { def: Level | 'auto'; pending?: boolean }) | undefined {
  const c = config()
  const base = CATALOG.find((t) => t.code === code)
  const o = c.types[code]
  if (base) return { ...base, def: base.level, level: o?.level ?? base.level }
  if (o) return { code, name: o.name ?? code, scene: o.scene ?? 'system', level: o.level, def: 'auto', desc: '', pending: o.pending }
  return undefined
}
export function types() {
  const c = config()
  const extra = Object.keys(c.types).filter((k) => !CATALOG.some((t) => t.code === k))
  return [...CATALOG.map((t) => t.code), ...extra].map((k) => typeOf(k)!).filter(Boolean)
}
export function setType(code: string, o: { level?: string; reset?: boolean; confirm?: boolean }) {
  const c = config()
  const cur = typeOf(code)
  if (!cur) throw new Error('没有这种消息')
  const lv = o.level === 'auto' ? 'auto' : levelOf(o.level)
  const t = { ...c.types }
  const isBase = CATALOG.some((x) => x.code === code)
  if (o.reset && isBase) delete t[code]
  else t[code] = { ...(t[code] ?? {}), level: lv ?? cur.level, pending: o.confirm || lv ? false : t[code]?.pending }
  kvSet('notifyCfg', { ...c, types: t })
  emit({ t: 'notify' })
}

// ---------- 记录 ----------
export interface EventResult { way: 'app' | 'channel' | 'fallback'; id?: string; name: string; ok?: boolean; error?: string; at?: number }
export interface NotifyEvent {
  id: number; ts: number; type: string; typeName: string; level: Level; key: string; title: string; body?: string; route?: string; project?: string
  recover?: boolean; status: 'sent' | 'partial' | 'failed' | 'skipped'; reason?: string; quiet?: boolean; results: EventResult[]; push?: number; alarm?: number
}
const REASON: Record<string, string> = {
  repeat: '同一件事刚发过（不重复）', not_notified: '恢复了，但之前没发过这件事', no_way: '这个等级没勾任何地方', silent: '只记一笔',
}
export const reasonText = (r?: string) => (r ? REASON[r] ?? r : '')

function saveEvent(e: Omit<NotifyEvent, 'id'> & { id?: number }): NotifyEvent {
  if (e.id) {
    db.prepare('UPDATE notify_events SET data = ? WHERE id = ?').run(JSON.stringify(e), e.id)
    emit({ t: 'notifyEvent', item: e })
    return e as NotifyEvent
  }
  const r = db.prepare('INSERT INTO notify_events (ts, data) VALUES (?, ?)').run(e.ts, JSON.stringify(e))
  const ev = { ...e, id: Number(r.lastInsertRowid) } as NotifyEvent
  db.prepare('UPDATE notify_events SET data = ? WHERE id = ?').run(JSON.stringify(ev), ev.id)
  emit({ t: 'notifyEvent', item: ev })
  return ev
}
function getEvent(id: number): NotifyEvent | undefined {
  const r = db.prepare('SELECT data FROM notify_events WHERE id = ?').get(id) as { data: string } | undefined
  return r ? JSON.parse(r.data) : undefined
}
/** 外部渠道结果回来：更新记录的状态 */
function patchResult(id: number, idx: number, r: Partial<EventResult>) {
  const e = getEvent(id)
  if (!e) return
  e.results[idx] = { ...e.results[idx], ...r }
  const tried = e.results.filter((x) => x.ok !== undefined)
  const bad = tried.filter((x) => x.ok === false && x.way !== 'app')
  // App 推送推出去了就算发了（手机有没有取走另看，没取走会改发）
  const good = e.results.filter((x) => x.ok || (x.way === 'app' && x.ok === undefined))
  if (e.status !== 'skipped') e.status = bad.length === 0 ? 'sent' : good.length ? 'partial' : 'failed'
  saveEvent(e)
}

export function listEvents(o: { status?: string; type?: string; q?: string; before?: number; limit?: number } = {}): NotifyEvent[] {
  const lim = Math.max(1, Math.min(500, Number(o.limit) || 100))
  const rows = db.prepare('SELECT data FROM notify_events WHERE id < ? ORDER BY id DESC LIMIT 2000').all(Number(o.before) || Number.MAX_SAFE_INTEGER) as { data: string }[]
  const q = String(o.q ?? '').trim().toLowerCase()
  const out: NotifyEvent[] = []
  for (const r of rows) {
    const e = JSON.parse(r.data) as NotifyEvent
    if (o.status && e.status !== o.status) continue
    if (o.type && e.type !== o.type) continue
    if (q && !`${e.title} ${e.body ?? ''} ${e.typeName}`.toLowerCase().includes(q)) continue
    out.push(e)
    if (out.length >= lim) break
  }
  return out
}

// ---------- 同一件事 ----------
interface KeyRow { key: string; sent: number; level: Level; open: number }
const keyRow = (k: string) => db.prepare('SELECT * FROM notify_keys WHERE key = ?').get(k) as KeyRow | undefined
const setKey = (k: string, sent: number, level: Level, open: boolean) => db.prepare('INSERT INTO notify_keys (key, sent, level, open) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET sent = excluded.sent, level = excluded.level, open = excluded.open').run(k, sent, level, open ? 1 : 0)

const minOf = (hm: string) => { const [h, m] = hm.split(':').map(Number); return h * 60 + m }
export function inQuiet(q: NotifyCfg['quiet'], now = new Date()): boolean {
  if (!q.on) return false
  const t = now.getHours() * 60 + now.getMinutes()
  const a = minOf(q.from)
  const b = minOf(q.to)
  return a === b ? false : a < b ? t >= a && t < b : t >= a || t < b
}

/** 点开去哪（外部渠道里的链接）：App 的路由换成网页地址 */
export function linkOf(route?: string): string {
  const base = (appCfg.publicUrl || '').replace(/\/$/, '')
  if (!base) return ''
  if (!route) return base
  const [page, id] = route.split('/')
  if (page === 'chat' && id) return `${base}/#/${encodeURIComponent(id)}`
  if (page === 'workspace' && id) return `${base}/#/workspace/workspace;id=${encodeURIComponent(id)}`
  if (page === 'issue' && id) return `${base}/#/workspace/issue;id=${encodeURIComponent(id)}`
  if (page === 'inbox') return `${base}/#/apps/inbox`
  return base
}

const devicesOn = () => all<Device>('devices').filter((d) => d.enabled !== false)
const channelsFor = (ids: string[], project?: string) => all<channels.Notifier>('notifiers')
  .filter((n) => ids.includes(n.id) && n.enabled && (!n.projects?.length || (project ? n.projects.includes(project) : true)))

// ---------- 发 ----------
export interface NotifyInput {
  /** 消息类型（CATALOG 里的 code；没登记的第一次出现自动登记、标待确认） */
  type: string
  /** 调用方给的等级：类型设成「跟随来源」时用它；待确认的类型不会比它低 */
  level?: Level | string
  /** 同一件事：去重、恢复、追着响都按它；不写 = 类型 + 标题 */
  key?: string
  title: string
  body?: string
  /** App 路由：chat/<会话> · workspace/<项目> · issue/<问题> · inbox */
  route?: string
  /** 项目 id：渠道按项目筛 */
  project?: string
  /** 问题恢复了：之前发过才发，并停掉追着响 */
  recover?: boolean
  /** 不管不重复 / 免打扰（发测试用） */
  force?: boolean
  /** 只记一笔不发（让这件事重新计时） */
  silent?: boolean
  /** 等你决定：卡片消息 id 和按钮（手机通知上直接点） */
  msg?: string
  actions?: { id: string; label: string; style?: string }[]
}

export function notify(a: NotifyInput): NotifyEvent {
  const c = config()
  let t = typeOf(a.type)
  const src = levelOf(a.level)
  if (!t) {
    // 没登记过的类型：自动加进来、待确认；等级先用来源给的（没给就一般）
    c.types[a.type] = { level: src ?? 'normal', pending: true, name: a.type }
    kvSet('notifyCfg', c)
    emit({ t: 'notify' })
    t = typeOf(a.type)!
  }
  let level: Level = t.level === 'auto' ? src ?? 'normal' : t.level
  if (t.pending && src && RANK[src] > RANK[level]) level = src
  const key = String(a.key || `${a.type}:${a.title}`).slice(0, 200)
  const now = Date.now()
  const base: Omit<NotifyEvent, 'id'> = {
    ts: now, type: a.type, typeName: t.name, level, key, title: String(a.title).slice(0, 200), body: a.body ? String(a.body).slice(0, 2000) : undefined,
    route: a.route, project: a.project, recover: a.recover || undefined, status: 'sent', results: [],
  }
  const ks = keyRow(key)
  if (a.silent) { setKey(key, ks?.sent ?? 0, level, false); stopAlarms(key, '恢复了'); return saveEvent({ ...base, status: 'skipped', reason: 'silent' }) }
  if (a.recover) {
    stopAlarms(key, '恢复了')
    if (!ks?.open) return saveEvent({ ...base, status: 'skipped', reason: 'not_notified' })
    level = ks.level
    base.level = level
    setKey(key, now, level, false)
  } else {
    if (!a.force && ks && ks.open && now - ks.sent < c.repeatMin * 60_000) return saveEvent({ ...base, status: 'skipped', reason: 'repeat' })
    setKey(key, now, level, true)
  }
  const quiet = !a.force && inQuiet(c.quiet) && RANK[level] < RANK[c.quiet.pass]
  const way = c.ways[level]
  const decide = a.type === 'emp.decide'
  const chans = quiet ? [] : channelsFor(way.channels, a.project)
  const devs = devicesOn()
  if (!way.app && !chans.length && !(decide || level === 'critical')) return saveEvent({ ...base, status: 'skipped', reason: quiet ? '免打扰时段（只记一笔）' : 'no_way' })
  const ev = saveEvent({ ...base, quiet: quiet || undefined })
  // App 推送
  let pushId: number | undefined
  let alarmId: number | undefined
  if (way.app) {
    if (!devs.length) ev.results.push({ way: 'app', name: 'App 推送', ok: false, error: '没有装 App 的手机' })
    else {
      // 测试（force）只响一次，不追着响
      if (level === 'critical' && !a.recover && !a.force && c.alarm.on) alarmId = newAlarm(key, ev.id, base)
      pushId = push({
        kind: decide ? 'decide' : level === 'critical' && !a.recover ? 'alarm' : 'info', title: base.title, body: base.body, route: a.route, level, scene: t.scene,
        quiet: quiet || undefined, alarm: alarmId, msg: a.msg, actions: a.actions, event: ev.id,
      })
      ev.results.push({ way: 'app', name: `App 推送（${devs.length} 台手机）`, at: now })
    }
  }
  // 外部渠道
  const msg = { title: base.title, body: base.body ?? '', level, link: linkOf(a.route) }
  const used = new Set<string>()
  for (const n of chans) {
    used.add(n.id)
    const idx = ev.results.push({ way: 'channel', id: n.id, name: n.name }) - 1
    send(n, msg, (error) => patchResult(ev.id, idx, { ok: !error, error, at: Date.now() }))
  }
  ev.push = pushId
  ev.alarm = alarmId
  saveEvent(ev)
  // 推不到就改发：严重 / 等你决定，手机没取走（或者没装 App）就发到接这个项目的外部渠道（发过的不再发）
  if (c.fallback.on && !a.recover && (level === 'critical' || decide) && !quiet) {
    const go = () => {
      if (pushId && gotAt(pushId)) return
      const e = getEvent(ev.id)
      if (!e) return
      // 短信按条收费：只有「严重」的才改发短信（等你决定的不发）
      const rest = all<channels.Notifier>('notifiers').filter((n) => n.enabled && !used.has(n.id) && (n.kind !== 'sms' || level === 'critical') && (!n.projects?.length || !a.project || n.projects.includes(a.project)))
      for (const n of rest) {
        const idx = e.results.push({ way: 'fallback', id: n.id, name: `${n.name}（手机没收到，改发）` }) - 1
        saveEvent(e)
        send(n, msg, (error) => patchResult(e.id, idx, { ok: !error, error, at: Date.now() }))
      }
    }
    if (!pushId) go()
    else setTimeout(go, c.fallback.afterMin * 60_000).unref()
  }
  return ev
}

/** 不想等、也不想出错影响主流程 */
export function notifySafe(a: NotifyInput): void {
  try { notify(a) } catch (e) { console.warn('通知出错（已接住）：', (e as Error).message) }
}

// ---------- 严重的追着响 ----------
export interface Alarm { id: number; ts: number; key: string; event: number; title: string; body?: string; route?: string; n: number; next: number; active: boolean; end?: string; endAt?: number }
function newAlarm(key: string, event: number, b: { title: string; body?: string; route?: string }): number {
  stopAlarms(key, '有新的一条', false)
  const c = config()
  const data = { key, event, title: b.title, body: b.body, route: b.route, n: 1, next: Date.now() + c.alarm.everyMin * 60_000 }
  const r = db.prepare('INSERT INTO notify_alarms (ts, key, active, data) VALUES (?, ?, 1, ?)').run(Date.now(), key, JSON.stringify(data))
  return Number(r.lastInsertRowid)
}
const rowAlarm = (r: { id: number; ts: number; key: string; active: number; data: string }): Alarm => ({ ...JSON.parse(r.data), id: r.id, ts: r.ts, key: r.key, active: !!r.active })
export function listAlarms(activeOnly = false): Alarm[] {
  const rows = db.prepare(`SELECT * FROM notify_alarms ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY id DESC LIMIT 100`).all() as any[]
  return rows.map(rowAlarm)
}
function endAlarm(a: Alarm, why: string, clear = true) {
  db.prepare('UPDATE notify_alarms SET active = 0, data = ? WHERE id = ?').run(JSON.stringify({ ...a, active: false, end: why, endAt: Date.now() }), a.id)
  if (clear) push({ kind: 'clear', title: a.title, alarm: a.id })
  emit({ t: 'notify' })
}
/** 这件事的追着响全停（确认 / 恢复） */
export function stopAlarms(key: string, why: string, clear = true) {
  for (const r of db.prepare('SELECT * FROM notify_alarms WHERE key = ? AND active = 1').all(key) as any[]) endAlarm(rowAlarm(r), why, clear)
}
/** 「我知道了」/ 网页上停：同一件事的都停 */
export function ackAlarm(id: number, by: string): boolean {
  const r = db.prepare('SELECT * FROM notify_alarms WHERE id = ?').get(id) as any
  if (!r) return false
  stopAlarms(r.key, by)
  return true
}
export function tickAlarms(now = Date.now()) {
  const c = config()
  for (const r of db.prepare('SELECT * FROM notify_alarms WHERE active = 1').all() as any[]) {
    const a = rowAlarm(r)
    if (!c.alarm.on) { endAlarm(a, '追着响关掉了'); continue }
    if (a.next > now) continue
    if (a.n >= c.alarm.max) { endAlarm(a, `响了 ${a.n} 次没人确认`, false); continue }
    const n = a.n + 1
    push({ kind: 'alarm', title: `${a.title}（第 ${n} 次提醒）`, body: a.body, route: a.route, level: 'critical', scene: typeOf(String(getEvent(a.event)?.type ?? ''))?.scene ?? 'log', alarm: a.id, event: a.event })
    db.prepare('UPDATE notify_alarms SET data = ? WHERE id = ?').run(JSON.stringify({ ...a, n, next: now + c.alarm.everyMin * 60_000 }), a.id)
  }
}

// ---------- 场景（手机取） ----------
export function scenes() {
  const c = config()
  return { v: c.sceneV, scenes: SCENES.map((s) => ({ code: s.code, name: s.name, ...s.def, ...(c.scenes[s.code] ?? {}), types: CATALOG.filter((t) => t.scene === s.code).map((t) => t.name) })) }
}

/** 网页「通知」页要的全部 */
export function overview() {
  const c = config()
  return {
    cfg: c,
    levels: LEVELS.map((l) => ({ code: l, name: LEVEL_ZH[l] })),
    types: types(),
    scenes: scenes().scenes,
    devices: all<Device>('devices').map(({ tokenHash: _t, ...d }) => d),
    alarms: listAlarms(true),
    projects: all<Workspace>('workspaces').map((w) => ({ id: w.id, name: w.name })),
  }
}

// 每分钟：追着响；清理 90 天前的记录、半年没用的 key
const timer = setInterval(() => {
  try {
    tickAlarms()
    const old = Date.now() - 90 * 86400_000
    db.prepare('DELETE FROM notify_events WHERE ts < ?').run(old)
    db.prepare('DELETE FROM notify_alarms WHERE active = 0 AND ts < ?').run(old)
    db.prepare('DELETE FROM notify_keys WHERE sent < ?').run(Date.now() - 180 * 86400_000)
  } catch (e) { console.warn('通知定时出错：', (e as Error).message) }
}, 30_000)
timer.unref()

export const _test = { getEvent, keyRow }
