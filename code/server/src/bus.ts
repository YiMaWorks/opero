// 实时推送：网页开着一条 SSE（/api/events），后台有变化就推一条事件，网页按事件改自己的数据。
// 事件：put（某个集合里新增 / 改了一项）· del · msg（消息新增或改了）· msgDel · audit · settings · me · usage · toast
// 手机外壳收不到 SSE（WebView 在后台会被停）：提醒另外进推送队列，外壳长轮询 /api/app/push 取。
import type { ServerResponse } from 'node:http'
import { db } from './db.ts'

const clients = new Set<ServerResponse>()

export function addClient(res: ServerResponse) {
  clients.add(res)
  res.on('close', () => clients.delete(res))
}

export function emit(ev: Record<string, unknown>) {
  const line = `data: ${JSON.stringify(ev)}\n\n`
  for (const c of clients) {
    try { c.write(line) } catch { clients.delete(c) }
  }
}

// 心跳：nginx 等代理 60 秒没数据会断
setInterval(() => { for (const c of clients) { try { c.write(': ping\n\n') } catch { clients.delete(c) } } }, 25_000).unref()

// ---------- 手机推送队列 ----------
// 写推送只走通知中心（notifyhub.notify），别的地方不要直接调 push()。
export interface PushItem {
  id: number
  /** decide = 等你决定；alarm = 严重（追着响）；clear = 收掉那条追着响的通知；info = 其它 */
  kind: 'decide' | 'info' | 'alarm' | 'clear'
  title: string
  body?: string
  route?: string
  /** 等级：critical / high / normal / low */
  level?: string
  /** 手机按场景选通知渠道（/api/app/notify-scenes） */
  scene?: string
  /** 免打扰时段：照推，手机静音显示 */
  quiet?: boolean
  /** 追着响的编号：同一个编号覆盖上一条；「我知道了」= POST /api/app/alarms/:id/ack */
  alarm?: number
  /** 等你决定的卡片：消息 id + 按钮（手机通知上直接点，POST /api/messages/:msg/action） */
  msg?: string
  actions?: { id: string; label: string; style?: string }[]
  /** 通知记录编号 */
  event?: number
  /** 旧字段：出错类 */
  error?: boolean
}
const waiters = new Set<() => void>()

export function push(item: Omit<PushItem, 'id'>): number {
  const r = db.prepare('INSERT INTO push (ts, data) VALUES (?, ?)').run(Date.now(), JSON.stringify(item))
  db.prepare('DELETE FROM push WHERE ts < ?').run(Date.now() - 7 * 86400_000)
  for (const w of [...waiters]) w()
  return Number(r.lastInsertRowid)
}

/** 手机取走了这几条（推不到就改发看它） */
export function markGot(ids: number[]) {
  if (!ids.length) return
  const st = db.prepare('UPDATE push SET got = ? WHERE id = ? AND got IS NULL')
  const now = Date.now()
  for (const id of ids) st.run(now, id)
}
export function gotAt(id: number): number | null {
  const r = db.prepare('SELECT got FROM push WHERE id = ?').get(id) as { got: number | null } | undefined
  return r?.got ?? null
}

export function pushAfter(after: number): { last: number; items: PushItem[] } {
  const lastRow = db.prepare('SELECT MAX(id) AS m FROM push').get() as { m: number | null }
  const last = lastRow.m ?? 0
  if (after < 0) return { last, items: [] }
  const rows = db.prepare('SELECT id, data FROM push WHERE id > ? ORDER BY id LIMIT 20').all(after) as { id: number; data: string }[]
  return { last, items: rows.map((r) => ({ ...JSON.parse(r.data), id: r.id })) }
}

/** 长轮询：没有新的就等到有，或者等满 waitSec 秒 */
export function waitPush(after: number, waitSec: number): Promise<{ last: number; items: PushItem[] }> {
  const now = pushAfter(after)
  if (now.items.length || waitSec <= 0 || after < 0) return Promise.resolve(now)
  return new Promise((resolve) => {
    const done = () => { waiters.delete(done); clearTimeout(t); resolve(pushAfter(after)) }
    const t = setTimeout(done, Math.min(waitSec, 30) * 1000)
    waiters.add(done)
  })
}
