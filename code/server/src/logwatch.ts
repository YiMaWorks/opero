// 项目日志扫描（项目 → 日志）：项目里配好要扫的日志和负责的员工，扫到问题记进问题清单，交给负责的员工去查、去修；
// 只有新的严重问题、修好又出现才提醒主人。
//   谁读：装了 Agent 的那台由 Agent 实时读（logtail.ts，2 秒一次，照 superAdmin）；Opero 这台没装 Agent 就 Opero 自己实时读；
//         只用 SSH 的、Agent 还没升到 AGENT_MIN 的：Opero 每分钟经它跑一段只读脚本读新增（readCmd）。
//   读：文件记着 inode + 读到哪（轮转 / 截断从头读，第一次见的从末尾开始），落后 50MB 以上直接跳到最新；
//       systemd 服务 / docker 容器：实时的常驻 -f，每分钟的按时间读（--since）。
//   认：按行首级别 / JSON 的 level 认 ERROR、FATAL（关键词认出来的最多算「错误」）；登记的规则（关键词 / 正则）按它的等级；
//       排除词、「以后不管这个」都不算。异常堆栈多行合成一条。
//   合并：第一行去掉时间、编号、IP、引号里的内容算指纹，同一个项目里同一个指纹 = 一个问题（几台服务器一样的也是一个）。
//   交给员工：每轮一个项目合成一条消息；已经在修 / 已知 / 忽略的只加次数；测试环境只记不交、不提醒。
// 说明见 docs/需求-通知与日志.md 第三节。
import crypto from 'node:crypto'
import { all, get, kvGet, kvSet } from './db.ts'
import { emit } from './bus.ts'
import { execOn } from './ssh.ts'
import * as issues from './issues.ts'
import * as runner from './runner.ts'
import { notifySafe } from './notifyhub.ts'
import type { Deploy, Employee, Issue, LogRule, LogWatch, ProjectLog, Server, Workspace } from './types.ts'
import { buildsOf } from './build.ts'
import path from 'node:path'
import * as agents from './agents.ts'
import { cfg } from './config.ts'
const LOCAL = 'local'
import { deployProtected } from './env.ts'

const MAX_BYTES = 512 * 1024
const JUMP = 50 * 1024 * 1024
const MAX_LINES = 5000

const SEV: Record<Level, Issue['severity']> = { critical: 'high', high: 'mid', normal: 'low' }

// ---------- 每条日志读到哪 ----------
/** mode：谁在读（agent 实时 / local Opero 自己实时 / poll 每分钟） */
interface LogState { files: Record<string, { ino: string; off: number }>; since?: number; scanned?: number; error?: string; hits?: number; note?: string; mode?: Mode }
const states = () => kvGet<Record<string, LogState>>('logwatchState', {})
const saveState = (id: string, st: LogState) => { const all = states(); all[id] = st; kvSet('logwatchState', all) }
export const stateOf = (id: string): LogState | undefined => states()[id]

export function defaultWatch(): LogWatch { return { on: false, logs: [], rules: [], levelRule: true, ignores: [] } }
export const watchOf = (w: Workspace): LogWatch => ({ ...defaultWatch(), ...(w.logWatch ?? {}) })

/** 从我们自己的发布目标知道的日志（不去服务器上找）：每个发到服务器的目标 → 部署目录（扫里面和下一层的 *.log）、
 *  发完重启的 systemd 服务（编译组件里设的）。环境照目标算（像生产的 = 生产，别的 = 测试）；已经加了的不再给 */
export interface Suggest { server: string; kind: ProjectLog['kind']; path: string; env: ProjectLog['env']; from: string; why: string }
export function suggest(w: Workspace): Suggest[] {
  const lw = watchOf(w)
  const have = new Set(lw.logs.map((l) => `${l.server}|${l.kind}|${l.path.replace(/\/+$/, '')}`))
  const out: Suggest[] = []
  const seen = new Set<string>()
  const add = (x: Suggest) => {
    const k = `${x.server}|${x.kind}|${x.path.replace(/\/+$/, '')}`
    if (have.has(k) || seen.has(k) || checkLog(x)) return
    seen.add(k)
    out.push(x)
  }
  const builds = buildsOf(w)
  for (const d of w.deploys ?? [] as Deploy[]) {
    if (d.package || !d.servers?.length) continue
    const env: ProjectLog['env'] = deployProtected(d, (id) => get<Server>('servers', id)) ? '生产' : '测试'
    const b = d.build === 'none' ? undefined : d.build ? builds.find((x) => x.id === d.build) : builds.length === 1 ? builds[0] : undefined
    const svc = (b?.service ?? '').replace(/[^A-Za-z0-9@._-]/g, '')
    for (const sv of d.servers) {
      if (svc) add({ server: sv, kind: 'service', path: svc.endsWith('.service') ? svc : `${svc}.service`, env, from: d.name, why: '发布后重启的服务' })
      if (d.dir) add({ server: sv, kind: 'dir', path: d.dir.replace(/\/+$/, ''), env, from: d.name, why: '部署目录' })
    }
  }
  return out
}

const SAFE_PATH = /^\/[\w./*@+-]+$/
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export function checkLog(l: Partial<ProjectLog>): string | undefined {
  if (!l.server || !get<Server>('servers', l.server)) return '选一台服务器'
  const p = String(l.path ?? '').trim()
  if (l.kind === 'file' || l.kind === 'dir') { if (!SAFE_PATH.test(p) || p.split('/').includes('..')) return '日志路径要是绝对路径（可以带 *）' }
  else if (l.kind === 'service') { if (!/^[\w@.:-]+$/.test(p)) return '服务名不对' }
  else if (l.kind === 'docker') { if (!/^[\w.-]+$/.test(p)) return '容器名不对' }
  else return '类型：文件 / 目录 / 系统服务 / docker 容器'
  return undefined
}

/** 读新增部分的命令（只读）。输出用一次性的分隔符分段，免得日志内容里正好有一样的字 */
export function readCmd(l: ProjectLog, st: LogState | undefined, tag: string): string {
  if (l.kind === 'service' || l.kind === 'docker') {
    const since = st?.since
    const head = `echo "@@${tag} T $(date +%s)"`
    if (!since) return head // 第一次：只记下时间，下次从这里开始读
    return l.kind === 'service'
      ? `${head}; journalctl -u ${shq(l.path)} --since @${since} -o short-iso --no-pager 2>&1 | tail -n ${MAX_LINES}`
      : `${head}; docker logs --since ${since} -t ${shq(l.path)} 2>&1 | tail -n ${MAX_LINES}`
  }
  // 目录：里面和下一层的 *.log（部署目录下常见 logs/ 子目录）
  const glob = l.kind === 'dir' ? `${l.path.replace(/\/+$/, '')}/*.log ${l.path.replace(/\/+$/, '')}/*/*.log` : l.path
  const prev = Object.entries(st?.files ?? {}).map(([f, p]) => `${p.ino} ${p.off} ${f}`).join('\n')
  const first = st?.scanned ? 0 : 1
  return [
    `P=$(cat <<'__OPERO_POS__'\n${prev}\n__OPERO_POS__\n)`,
    `for f in ${glob}; do`,
    `  [ -f "$f" ] || continue`,
    `  s=$(stat -c '%i %s' "$f" 2>/dev/null) || continue; ino=\${s% *}; sz=\${s#* }`,
    `  prev=$(printf '%s\\n' "$P" | awk -v f="$f" '$3==f{print $1" "$2; exit}')`,
    `  pino=\${prev% *}; poff=\${prev#* }`,
    // 第一次扫这条日志：从末尾开始（不翻旧账）；之后新冒出来的文件（按天滚的）从头读；inode 变了 / 变小了 = 轮转或截断，从头读
    `  if [ -z "$prev" ]; then if [ ${first} = 1 ]; then start=$sz; else start=0; fi`,
    `  elif [ "$pino" != "$ino" ] || [ "$sz" -lt "$poff" ]; then start=0; else start=$poff; fi`,
    `  if [ $((sz - start)) -gt ${JUMP} ]; then echo "@@${tag} J $f $((sz - start))"; start=$((sz - ${MAX_BYTES})); fi`,
    `  n=$((sz - start)); [ $n -gt ${MAX_BYTES} ] && n=${MAX_BYTES}`,
    `  echo "@@${tag} F $ino $((start + n)) $f"`,
    `  [ $n -gt 0 ] && tail -c +$((start + 1)) "$f" | head -c $n`,
    `  echo`,
    `done`,
  ].join('\n')
}

export interface Chunk { file: string; text: string }
/** 把输出拆回每个文件的新内容，顺便更新读到哪 */
export function parseOut(out: string, tag: string, st: LogState): { chunks: Chunk[]; jumped: string[] } {
  const chunks: Chunk[] = []
  const jumped: string[] = []
  const files: LogState['files'] = {}
  let cur: Chunk | null = null
  for (const line of out.split('\n')) {
    if (line.startsWith(`@@${tag} `)) {
      const [, k, a, b, ...rest] = line.split(' ')
      if (k === 'T') { st.since = Number(a) || st.since; cur = { file: '', text: '' }; chunks.push(cur); continue }
      if (k === 'J') { jumped.push(a); continue }
      if (k === 'F') { const f = rest.join(' '); files[f] = { ino: a, off: Number(b) || 0 }; cur = { file: f, text: '' }; chunks.push(cur); continue }
    }
    if (cur) cur.text += line + '\n'
  }
  if (Object.keys(files).length || !chunks.some((c) => !c.file)) st.files = files
  return { chunks, jumped }
}

// 认问题（级别、合并堆栈、指纹、规则）在 logparse.ts：Agent 也用同一份
export { levelOf, normalize, records, scanText, type Hit } from './logparse.ts'
import { fingerprint, scanText, type Hit, type Level } from './logparse.ts'
import { Tailer, type TailLog, type TailOut } from './logtail.ts'

// ---------- 谁来读：装了 Agent 的那台 Agent 实时读；Opero 这台（没装 Agent）Opero 自己实时读；只用 SSH 的每分钟去读一次 ----------
/** Agent 从这个版本起会实时读日志（t: 'logs'）；旧的照每分钟经它跑命令读，等它自己升级 */
export const AGENT_MIN = '0.49.0'
export type Mode = 'agent' | 'local' | 'poll'
export function modeOf(sv: Server): Mode {
  if (agents.isAgent(sv)) return agents.agentAtLeast(sv, AGENT_MIN) ? 'agent' : 'poll'
  return sv.id === LOCAL ? 'local' : 'poll'
}
const empOf = (w: Workspace, lw: LogWatch) => (lw.employee ? get<Employee>('employees', lw.employee) : undefined)

/** 扫到的问题 → 问题清单；返回要交给员工的（新的 / 又出现的、还没人在管的） */
function handleHits(w: Workspace, l: ProjectLog, sv: Server, hits: Hit[]): Issue[] {
  const out: Issue[] = []
  for (const h of hits) {
    const lv = (['critical', 'high', 'normal'] as const).includes(h.level as Level) ? h.level as Level : 'high'
    // 指纹在这边按样例第一行重算（老的 Agent 算法旧，按它的算会把同一个问题记成好几条）
    const fp = h.sample ? fingerprint(String(h.sample).split('\n')[0], h.rule) : h.fp
    const rec = issues.recordLog({ key: `log:${w.id}:${fp}`, title: String(h.title).slice(0, 120), severity: SEV[lv], server: sv.id, workspace: w.id, log: l.id, sample: String(h.sample ?? '').slice(0, 4000), count: Math.max(1, Math.min(1e6, Number(h.count) || 1)) })
    const i = rec.issue
    if (l.env === '测试') continue // 测试环境只记
    // 提醒主人：新的严重问题、修好又出现的（等级跟问题走）
    if ((rec.isNew && lv === 'critical') || rec.reopened) notifySafe({ type: rec.reopened ? 'issue.reopen' : 'issue.new', level: lv === 'critical' ? 'critical' : 'high', key: `issue:${i.id}`, title: `【${l.env}】${rec.reopened ? '又出现了' : '新问题'}：${i.title}`, body: `${l.env} · ${w.name} · ${sv.name} · ${l.path}`, route: `issue/${i.id}`, project: w.id })
    if (i.status === 'new') out.push(i)
  }
  return out
}

/** 交给员工：同一个项目十几秒内扫到的合成一条消息 */
const pendingHand = new Map<string, Issue[]>()
function queueHand(w: Workspace, list: Issue[], wait = 15_000) {
  if (!list.length) return
  const cur = pendingHand.get(w.id)
  if (cur) { cur.push(...list); return }
  pendingHand.set(w.id, [...list])
  setTimeout(() => {
    const all1 = pendingHand.get(w.id) ?? []
    pendingHand.delete(w.id)
    const fresh = get<Workspace>('workspaces', w.id)
    if (!fresh) return
    const lw = watchOf(fresh)
    // 等的这十几秒里有人管了的（主人点了已知 / 忽略）不交
    const still = all1.map((i) => get<Issue>('issues', i.id)).filter((i): i is Issue => !!i && i.status === 'new')
    const emp = empOf(fresh, lw)
    if (emp && still.length) handOver(fresh, emp, still)
    else if (!emp && still.length) notifySafe({ type: 'issue.new', level: 'high', key: `logwatch:noemp:${w.id}`, title: `项目「${w.name}」的日志扫到问题，但没有负责的员工`, body: '到「项目 → 日志」选一个负责的员工', route: `workspace/${w.id}`, project: w.id })
  }, wait).unref()
}

/** 新问题合成一条消息交给负责的员工 */
function handOver(w: Workspace, emp: Employee, list: Issue[]) {
  const uniq = [...new Map(list.map((i) => [i.id, i])).values()].slice(0, 8)
  if (!uniq.length) return
  for (const i of uniq) issues.markChecking(i.id, emp.id) // 自动交过去的只查不改：改不改主人定
  const logs = watchOf(w).logs
  const where = (i: Issue) => { const l = logs.find((x) => x.id === i.log); const sv = l && get<Server>('servers', l.server); return [l && `【${l.env}】`, sv?.name, l?.path].filter(Boolean).join(' · ') }
  const text = [
    `【日志扫描】项目「${w.name}」的日志里有 ${uniq.length} 个新问题，交给你先查（只查不改）：`,
    ...uniq.map((i, n) => [
      `${n + 1}. ${i.title}（问题清单 ${i.id}，${i.severity === 'high' ? '严重' : i.severity === 'mid' ? '错误' : '一般'}）`,
      `   在哪：${where(i)}；出现 ${i.count} 次，第一次 ${new Date(i.first).toLocaleString('zh-CN')}${i.note ? `；${i.note}` : ''}`,
      '```', i.sample.slice(0, 1500), '```',
    ].join('\n')),
    '这次只查，不要改：不改代码、不提交、不动服务器上的文件和配置、不改数据库数据（log_scan 看前后文和出现频率、看代码、只读查库都行）。查清原因、影响范围（哪个环境、影响哪些用户 / 数据），给出建议怎么改（几种方案和风险）。每查完一个用 issue_update status=checked，cause 写原因、note 写建议，它会回到主人的「待处理」，改不改主人定；查下来是正常现象、外部原因的也写清楚。',
  ].join('\n')
  void runner.send(emp.id, text).catch((e) => console.warn('日志扫描交给员工失败：', (e as Error).message))
}

/** 每台要实时读的：所有开着的项目里、在这台上的日志（带上项目的规则） */
function tailsFor(serverId: string): TailLog[] {
  const out: TailLog[] = []
  for (const w of all<Workspace>('workspaces')) {
    const lw = watchOf(w)
    if (!lw.on) continue
    for (const l of lw.logs) if (l.server === serverId) out.push({ id: l.id, kind: l.kind, path: l.path, levelRule: lw.levelRule, rules: lw.rules, ignores: lw.ignores })
  }
  return out
}
const findLog = (logId: string): { w: Workspace; l: ProjectLog } | undefined => {
  for (const w of all<Workspace>('workspaces')) { const l = watchOf(w).logs.find((x) => x.id === logId); if (l) return { w, l } }
  return undefined
}

/** 实时读的那边报上来的（Agent POST /api/agent/logs，或者 Opero 自己读的） */
export function ingest(serverId: string, o: Partial<TailOut>) {
  const sv = get<Server>('servers', serverId)
  if (!sv) return
  const byLog = new Map<string, Hit[]>()
  for (const h of (Array.isArray(o.hits) ? o.hits : []).slice(0, 500)) { if (!h?.log || !h.fp) continue; byLog.set(h.log, [...(byLog.get(h.log) ?? []), h]) }
  const touched = new Set<string>()
  for (const [logId, hits] of byLog) {
    const f = findLog(logId)
    if (!f || f.l.server !== serverId || !watchOf(f.w).on) continue // 只认配在这台上的
    queueHand(f.w, handleHits(f.w, f.l, sv, hits))
    touched.add(f.w.id)
  }
  const all1 = states()
  for (const [logId, st] of Object.entries(o.states ?? {})) {
    const f = findLog(logId)
    if (!f || f.l.server !== serverId) continue
    const prev = all1[logId]
    all1[logId] = { files: {}, scanned: Number(st?.scanned) || Date.now(), error: st?.error ? String(st.error).slice(0, 300) : undefined, note: st?.note ? String(st.note).slice(0, 200) : undefined, hits: Number(st?.hits) || 0, mode: serverId === LOCAL && !agents.isAgent(sv) ? 'local' : 'agent' }
    if (!prev || prev.error !== all1[logId].error || prev.hits !== all1[logId].hits || Date.now() - (prev.scanned ?? 0) > 60_000) touched.add(f.w.id)
  }
  kvSet('logwatchState', all1)
  for (const id of touched) emit({ t: 'logwatch', ws: id })
}

// Opero 这台（没装 Agent）：Opero 自己实时读
let localTail: Tailer | null = null
const sentHash = new Map<string, { h: string; at: number }>()
/** 把要实时读的配置发给各台 Agent / Opero 自己（改了马上发，没改 5 分钟再发一次：Agent 重启、换版本也能接上） */
export function syncTails() {
  const servers = all<Server>('servers')
  for (const sv of servers) {
    const mode = modeOf(sv)
    if (mode === 'poll') continue
    const logs = tailsFor(sv.id)
    const h = JSON.stringify(logs)
    const prev = sentHash.get(sv.id)
    if (mode === 'local') {
      if (prev?.h === h) continue
      if (!localTail && !logs.length) { sentHash.set(sv.id, { h, at: Date.now() }); continue }
      localTail ??= new Tailer(path.join(cfg.data, 'logtail.json'), (o) => ingest(sv.id, o))
      localTail.configure(logs)
      sentHash.set(sv.id, { h, at: Date.now() })
      continue
    }
    if (!agents.agentOnline(sv)) continue
    if (prev?.h === h && Date.now() - prev.at < 5 * 60_000) continue
    if (!prev && !logs.length) continue // 从没配过、也没有要读的：不用发
    agents.sendTask(sv.id, { t: 'logs', logs } as any)
    sentHash.set(sv.id, { h, at: Date.now() })
  }
}

// ---------- 只用 SSH 的：每分钟去读一次 ----------
const busy = new Set<string>()
async function scanLog(w: Workspace, lw: LogWatch, l: ProjectLog): Promise<Issue[]> {
  if (busy.has(l.id)) return []
  const sv = get<Server>('servers', l.server)
  if (!sv) return []
  busy.add(l.id)
  const st: LogState = { files: {}, ...(stateOf(l.id) ?? {}), mode: 'poll' }
  let out: Issue[] = []
  try {
    const tag = crypto.randomBytes(6).toString('hex')
    const r = await execOn(sv, readCmd(l, st, tag), 30_000)
    if (r.code !== 0 && !r.out.includes(`@@${tag}`)) throw new Error(r.out.trim().split('\n').pop()?.slice(0, 200) || `读不了（${r.code}）`)
    const { chunks, jumped } = parseOut(r.out, tag, st)
    const hits = scanText(chunks.map((c) => c.text).join('\n'), lw)
    st.scanned = Date.now()
    st.error = undefined
    st.hits = (st.hits ?? 0) + hits.reduce((a, h) => a + h.count, 0)
    st.note = jumped.length ? `落后太多，跳过了一部分：${jumped.join('、')}` : (l.kind === 'file' || l.kind === 'dir') && !Object.keys(st.files).length ? '没有匹配的日志文件' : undefined
    out = handleHits(w, l, sv, hits)
  } catch (e) {
    st.error = (e as Error).message.slice(0, 300)
    st.scanned = Date.now()
  } finally {
    saveState(l.id, st)
    busy.delete(l.id)
    emit({ t: 'logwatch', ws: w.id, log: l.id })
  }
  return out
}

/** 扫一个项目：只用 SSH 的现在去读一次（实时读的不用等，Opero 这台自己读的马上读一轮） */
export async function scanProject(w: Workspace, wait = 0): Promise<{ scanned: number; handed: number; live: number }> {
  const lw = watchOf(w)
  const found: Issue[] = []
  let polled = 0
  let live = 0
  for (const l of lw.logs) {
    const sv = get<Server>('servers', l.server)
    if (!sv) continue
    const mode = modeOf(sv)
    if (mode === 'poll') { found.push(...await scanLog(w, lw, l)); polled++ } else live++
  }
  if (live && localTail) { syncTails(); await localTail.tick() }
  queueHand(w, found, wait)
  return { scanned: polled, handed: found.length, live }
}

let running = false
export async function tick() {
  if (running) return
  running = true
  try {
    syncTails()
    for (const w of all<Workspace>('workspaces')) {
      const lw = watchOf(w)
      if (!lw.on || !lw.logs.length) continue
      await scanProject(w, 15_000).catch((e) => console.warn(`日志扫描「${w.name}」出错：`, (e as Error).message))
    }
  } finally { running = false }
}

/** 启动（main.ts 调）：马上发一次配置，之后每分钟（只用 SSH 的读一次、配置有变就发） */
export function start() {
  setTimeout(() => { void tick() }, 5_000).unref()
  setInterval(() => { void tick() }, 60_000).unref()
}

/** 测试用：只用 SSH 的那条路（每分钟读一次） */
export const _test = { pollLog: scanLog }
