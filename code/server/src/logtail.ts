// 实时读日志（照 superAdmin 的采集程序）：Agent 在它那台上跑（agent.ts），Opero 这台没装 Agent 时 Opero 自己跑（logwatch.ts）。
//   文件 / 目录：每 2 秒看一次新增（一分钟没新内容就 10 秒一次），每 15 秒重新对一次通配；记 inode + 读到哪（存盘，重启接着读）。
//       第一次配上的从末尾开始（不翻旧账），之后冒出来的新文件（按天滚的）从头读；inode 变了 / 变小了 = 轮转或截断，从头读；
//       每次最多读 256KB，落后 50MB 以上直接跳到最新（记一句）。
//   systemd 服务 / docker 容器：常驻 journalctl -f（JSON，记 journald 游标）/ docker logs -f -t（记最后一行的时间），退出了 10 秒后再起；
//       游标 / 时间也存盘：Agent 重启、journalctl 退出再起，都从记下的地方接着读，中间写的补上（不会漏）。
//   认问题用 logparse.ts；同一个指纹 5 分钟内第一次马上报，之后攒着每分钟报一次次数（不刷屏）。
// 只用 Node 自带的东西（Agent 也 import 它）。
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { scanText, type Hit, type Rules } from './logparse.ts'

export interface TailLog extends Rules { id: string; kind: 'file' | 'dir' | 'service' | 'docker'; path: string }
export interface TailHit extends Hit { log: string }
export interface TailState { scanned: number; error?: string; note?: string; hits: number }
export interface TailOut { hits: TailHit[]; states: Record<string, TailState> }

const READ_MAX = 256 * 1024
const JUMP = 50 * 1024 * 1024
const WINDOW = 5 * 60_000

interface Pos { ino: number; off: number }
/** at：服务 / 容器读到哪（journald 游标、docker 的时间戳），key = 那条日志的 kind|path（换了路径就重来） */
interface Saved { pos: Record<string, Record<string, Pos>>; logs?: TailLog[]; at?: Record<string, { key: string; at: string }> }

/** 起 journalctl / docker 的命令（测试能换成假的） */
export interface TailBins { journalctl?: string; docker?: string }

export class Tailer {
  private logs: TailLog[] = []
  private saved: Saved = { pos: {} }
  private files = new Map<string, string[]>() // log id → 对上通配的文件
  private globAt = 0
  private procs = new Map<string, { p: ChildProcess; buf: string; key: string; partial: string; skipTo?: string; dropped: boolean }>()
  private bins: TailBins
  private st = new Map<string, TailState>()
  private seen = new Map<string, number>() // log|fp → 上次报的时间
  private pending = new Map<string, TailHit>() // 攒着的次数
  private lastNew = Date.now()
  private lastFlush = 0
  private timer: NodeJS.Timeout | null = null
  private busy = false

  /** file：读到哪存在这里；send：有要报的就调（新问题马上，次数每分钟） */
  private file: string
  private send: (o: TailOut) => Promise<unknown> | void
  constructor(file: string, send: (o: TailOut) => Promise<unknown> | void, bins: TailBins = {}) {
    this.file = file
    this.send = send
    this.bins = bins
    try { this.saved = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* 第一次 */ }
    this.saved.pos ??= {}
  }

  /** 换一套要读的日志（Opero 配了 / 改了）：新加的从末尾开始，去掉的停掉 */
  configure(logs: TailLog[]) {
    const ids = new Set(logs.map((l) => l.id))
    for (const id of Object.keys(this.saved.pos)) if (!ids.has(id)) delete this.saved.pos[id]
    this.saved.at ??= {}
    for (const [id, a] of Object.entries(this.saved.at)) { const l = logs.find((x) => x.id === id); if (!l || `${l.kind}|${l.path}` !== a.key) delete this.saved.at[id] }
    for (const [id, x] of this.procs) if (!logs.some((l) => l.id === id && `${l.kind}|${l.path}` === x.key)) { try { x.p.kill() } catch { /* 没了 */ } this.procs.delete(id) }
    for (const l of logs) if (!this.saved.pos[l.id] && (l.kind === 'file' || l.kind === 'dir')) this.saved.pos[l.id] = {}
    this.logs = logs
    this.saved.logs = logs
    this.globAt = 0
    this.save()
    if (logs.length && !this.timer) this.loop()
    if (!logs.length && this.timer) { clearTimeout(this.timer); this.timer = null }
  }

  /** 重启后接着读上次配的（Opero 过几分钟也会再发一次） */
  resume() { if (this.saved.logs?.length) this.configure(this.saved.logs) }

  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; for (const x of this.procs.values()) { try { x.p.kill() } catch { /* 没了 */ } } this.procs.clear() }

  private loop() {
    const idle = Date.now() - this.lastNew > 60_000
    this.timer = setTimeout(() => { void this.tick().finally(() => { if (this.timer) this.loop() }) }, idle ? 10_000 : 2_000)
    this.timer.unref?.()
  }

  /** 一轮：读所有日志的新增 → 认问题 → 该报的报（测试直接调） */
  async tick(now = Date.now()) {
    if (this.busy) return
    this.busy = true
    try {
      if (now - this.globAt > 15_000) { this.globAt = now; for (const l of this.logs) if (l.kind === 'file' || l.kind === 'dir') this.files.set(l.id, expand(l)) }
      const hits: TailHit[] = []
      for (const l of this.logs) {
        const st = this.st.get(l.id) ?? { scanned: 0, hits: 0 }
        try {
          const text = l.kind === 'file' || l.kind === 'dir' ? this.readFiles(l, st) : this.readProc(l, st)
          st.scanned = now
          if (text) {
            this.lastNew = now
            for (const h of scanText(text, l)) { hits.push({ ...h, log: l.id }); st.hits += h.count }
          }
          if (st.error && !/退出了/.test(st.error)) st.error = undefined
        } catch (e) { st.error = (e as Error).message.slice(0, 200); st.scanned = now }
        this.st.set(l.id, st)
      }
      // 新的（这个指纹 5 分钟内没报过）马上报；别的攒着，每分钟报一次次数
      const now1: TailHit[] = []
      for (const h of hits) {
        const k = `${h.log}|${h.fp}`
        const at = this.seen.get(k) ?? 0
        if (now - at > WINDOW) { this.seen.set(k, now); now1.push(h) }
        else { const p = this.pending.get(k); if (p) p.count += h.count; else this.pending.set(k, { ...h }) }
      }
      const due = now - this.lastFlush > 60_000
      if (now1.length || due) {
        const out = [...now1, ...(due ? [...this.pending.values()] : [])]
        if (due) { this.pending.clear(); this.lastFlush = now; for (const [k, t] of this.seen) if (now - t > WINDOW * 2) this.seen.delete(k) }
        if (out.length || due) await Promise.resolve(this.send({ hits: out, states: Object.fromEntries(this.st) })).catch(() => {})
      }
      this.save()
    } finally { this.busy = false }
  }

  private readFiles(l: TailLog, st: TailState): string {
    const pos = (this.saved.pos[l.id] ??= {})
    const list = this.files.get(l.id) ?? []
    const first = Object.keys(pos).length === 0 && !st.scanned
    let text = ''
    const notes: string[] = []
    for (const f of list) {
      let s: fs.Stats
      try { s = fs.statSync(f) } catch { continue }
      if (!s.isFile()) continue
      const p = pos[f]
      let start = !p ? (first ? s.size : 0) : p.ino !== s.ino || s.size < p.off ? 0 : p.off
      if (s.size - start > JUMP) { notes.push(`${path.basename(f)} 落后太多，跳到了最新`); start = s.size - READ_MAX }
      const n = Math.min(READ_MAX, s.size - start)
      if (n > 0) {
        const fd = fs.openSync(f, 'r')
        try { const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, start); text += b.toString('utf8') + '\n' } finally { fs.closeSync(fd) }
      }
      pos[f] = { ino: s.ino, off: start + n }
    }
    for (const f of Object.keys(pos)) if (!list.includes(f)) delete pos[f]
    st.note = !list.length ? '没有匹配的日志文件' : notes.length ? notes.join('；') : undefined
    return text
  }

  private readProc(l: TailLog, st: TailState): string {
    const key = `${l.kind}|${l.path}`
    let x = this.procs.get(l.id)
    if (!x) {
      const at = this.saved.at?.[l.id]?.key === key ? this.saved.at[l.id].at : undefined
      const [cmd, args] = procArgs(l, at)
      const bin = (cmd === 'journalctl' ? this.bins.journalctl : this.bins.docker) ?? cmd
      const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      const cur = { p, buf: '', key, partial: '', skipTo: l.kind === 'docker' && at ? tsKey(at) : undefined, dropped: false }
      const onLine = (line: string) => {
        let text = line
        if (l.kind === 'service') {
          const j = journalText(line)
          if (!j) return
          text = j.text
          if (j.cursor) this.mark(l.id, key, j.cursor)
        } else {
          const ts = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s/)?.[1]
          if (ts) {
            // 从记下的时间接着读（--since 含那一刻）：那一刻以前的、正好是那一刻的都读过了
            if (cur.skipTo && tsKey(ts) <= cur.skipTo) return
            cur.skipTo = undefined
            this.mark(l.id, key, ts)
          }
        }
        cur.buf += text + '\n'
        // 一下子补读太多（停了很久）：只留最新的一段，记一句
        if (cur.buf.length > 4 * READ_MAX) { cur.buf = cur.buf.slice(-READ_MAX); cur.dropped = true }
      }
      const onData = (b: Buffer) => {
        const all = cur.partial + b.toString('utf8')
        const lines = all.split('\n')
        cur.partial = lines.pop() ?? ''
        if (cur.partial.length > 64 * 1024) { lines.push(cur.partial); cur.partial = '' }
        for (const ln of lines) if (ln.trim()) onLine(ln.replace(/\r$/, ''))
      }
      p.stdout?.on('data', onData)
      p.stderr?.on('data', (b: Buffer) => { if (l.kind === 'docker') onData(b); else { const t = b.toString('utf8').trim(); if (t) st.note = t.slice(0, 200) } })
      p.on('error', (e) => { st.error = `${cmd} 起不来：${e.message}` })
      p.on('close', (code) => {
        if (this.procs.get(l.id)?.p === p) {
          st.error = `${cmd} 退出了（${code}），10 秒后再起`
          setTimeout(() => { if (this.procs.get(l.id)?.p === p) this.procs.delete(l.id) }, 10_000).unref?.()
        }
      })
      x = cur
      this.procs.set(l.id, x)
      st.error = undefined
    }
    const text = x.buf
    x.buf = ''
    if (x.dropped) { st.note = '一下子补读的太多，只看了最新的一段'; x.dropped = false }
    return text
  }

  private mark(id: string, key: string, at: string) { (this.saved.at ??= {})[id] = { key, at } }

  private save() { try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.saved), { mode: 0o600 }) } catch { /* 下次再存 */ } }
}

/** 服务 / 容器的命令：at = 上次读到哪（journald 游标 / docker 时间），没有就从现在开始 */
export function procArgs(l: Pick<TailLog, 'kind' | 'path'>, at?: string): [string, string[]] {
  if (l.kind === 'service') return ['journalctl', ['-f', '-o', 'json', '--no-pager', '-u', l.path, ...(at ? ['--after-cursor', at] : ['-n', '0'])]]
  return ['docker', ['logs', '-f', '-t', '--since', at || '0s', l.path]]
}
/** journalctl -o json 的一行 → 「时间 程序: 内容」和游标 */
export function journalText(line: string): { text: string; cursor?: string } | null {
  let j: any
  try { j = JSON.parse(line) } catch { return null }
  if (!j || typeof j !== 'object') return null
  let msg = j.MESSAGE
  if (Array.isArray(msg)) msg = Buffer.from(msg).toString('utf8') // 不是 UTF-8 的消息 journald 给的是字节数组
  const us = Number(j.__REALTIME_TIMESTAMP)
  const ts = us ? new Date(us / 1000).toISOString() : ''
  const who = String(j.SYSLOG_IDENTIFIER ?? j._COMM ?? '')
  return { text: `${ts} ${who ? `${who}: ` : ''}${msg ?? ''}`.trim(), cursor: typeof j.__CURSOR === 'string' ? j.__CURSOR : undefined }
}
/** docker 的时间（RFC3339Nano，末尾的 0 会省掉）补齐成 9 位小数，才能按字符串比先后 */
export function tsKey(ts: string): string {
  return ts.replace(/(\.\d+)?Z$/, (_, f: string | undefined) => `.${(f ?? '.').slice(1).padEnd(9, '0')}Z`)
}

/** 通配展开（只支持文件名里的 *，目录 = 里面和下一层的 *.log） */
export function expand(l: Pick<TailLog, 'kind' | 'path'>): string[] {
  const pats = l.kind === 'dir' ? [`${l.path.replace(/\/+$/, '')}/*.log`, `${l.path.replace(/\/+$/, '')}/*/*.log`] : [l.path]
  const out = new Set<string>()
  for (const p of pats) for (const f of globOne(p)) out.add(f)
  return [...out].slice(0, 200)
}
function globOne(p: string): string[] {
  const parts = p.split('/').filter(Boolean)
  let cur = ['/']
  for (const part of parts) {
    const next: string[] = []
    for (const dir of cur) {
      if (!part.includes('*')) { next.push(path.join(dir, part)); continue }
      const re = new RegExp('^' + part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
      let names: string[] = []
      try { names = fs.readdirSync(dir) } catch { continue }
      for (const n of names) if (re.test(n) && !n.startsWith('.')) next.push(path.join(dir, n))
    }
    cur = next.slice(0, 500)
  }
  return cur.filter((f) => { try { return fs.statSync(f).isFile() } catch { return false } })
}
