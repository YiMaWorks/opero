// 项目的「待处理」（以前叫问题清单）：员工记下来、主人来处理的事。同一个问题按 key 合并计数。
//   线上问题（kind 没写 = prod）：日志扫描 / 员工巡检记的；新出现的严重问题发一张卡片给主人：修复 / 已知 / 忽略 7 天。
//   别的（bug 代码里的问题 / idea 优化建议 / decide 要主人定的 / todo 没做完的）：员工用 issue_report 记（可以一次好几条），
//   不发卡片，在会话右下角「待处理」里看。主人：交给员工修（好几条合成一条消息）/ 以后再说（到时间回来）/ 不用修（同样的不再进来）。
import { all, db, del, get, kvGet, kvSet, put, uid } from './db.ts'
import { emit } from './bus.ts'
import { audit, empSays, patchMsg } from './chat.ts'
import * as runner from './runner.ts'
import { notifySafe } from './notifyhub.ts'
import { fingerprint } from './logparse.ts'
import type { Card, Employee, Issue, Message, Server, Workspace } from './types.ts'

const save = (i: Issue) => { put('issues', i); emit({ t: 'put', coll: 'issues', item: i }); return i }
const SEV: Record<string, Issue['severity']> = { high: 'high', mid: 'mid', low: 'low', 严重: 'high', 一般: 'mid', 轻微: 'low' }
const SEV_ZH = { high: '严重', mid: '一般', low: '轻微' }
const KINDS = ['prod', 'bug', 'idea', 'decide', 'todo'] as const
export const KIND_ZH: Record<NonNullable<Issue['kind']>, string> = { prod: '线上问题', bug: '代码问题', idea: '优化建议', decide: '要你定', todo: '没做完' }
const kindOf = (v: unknown): Issue['kind'] => (KINDS as readonly string[]).includes(String(v)) ? (v as Issue['kind']) : undefined
/** 同一个问题又来了：状态怎么变。修好的 / 暂时忽略到期的回到待处理；「不用修」（没有到期时间）、以后再说、已知、在修的不动 */
function again(old: Issue, now: number): Partial<Issue> {
  const reopened = old.status === 'fixed' || (old.status === 'ignored' && !!old.ignoreUntil && old.ignoreUntil <= now)
  return reopened ? { status: 'new', note: old.status === 'fixed' ? '修过以后又出现了' : old.note, ignoreUntil: undefined } : {}
}

export function list(o: { status?: string; workspace?: string; kind?: string } = {}): Issue[] {
  return all<Issue>('issues').filter((i) => (!o.status || i.status === o.status) && (!o.workspace || i.workspace === o.workspace) && (!o.kind || (i.kind ?? 'prod') === o.kind)).sort((a, b) => b.last - a.last)
}

/** 日志扫到的、同一个问题被记成好几条的（以前网址、路径不同就算新问题）：按新的指纹合起来。
 *  只合「待处理」里还没人动过的（new）：次数加起来、时间取最早 / 最近，并进同一个项目里同指纹的那条（有人处理过的优先当留下的那条）；
 *  已经处理过的不动。返回合掉了几条 */
export function mergeDupes(): number {
  const groups = new Map<string, Issue[]>()
  for (const i of all<Issue>('issues')) {
    if (!i.key.startsWith('log:') || !i.workspace || !i.sample) continue
    const k = `log:${i.workspace}:${fingerprint(i.sample.split('\n')[0])}`
    groups.set(k, [...(groups.get(k) ?? []), i])
  }
  let n = 0
  for (const [k, list] of groups) {
    const keep = list.find((i) => i.status !== 'new') ?? [...list].sort((a, b) => a.first - b.first)[0]
    const dupes = list.filter((i) => i.id !== keep.id && i.status === 'new')
    if (!dupes.length && keep.key === k) continue
    save({ ...keep, key: k, count: keep.count + dupes.reduce((a, i) => a + i.count, 0), first: Math.min(keep.first, ...dupes.map((i) => i.first)), last: Math.max(keep.last, ...dupes.map((i) => i.last)) })
    for (const d of dupes) { del('issues', d.id); emit({ t: 'del', coll: 'issues', id: d.id }); n++ }
  }
  return n
}
// 升级后合一次（指纹算法改过就加版本号）
if (kvGet<number>('issueFp', 0) < 2) { try { const n = mergeDupes(); if (n) console.log(`待处理：合并了 ${n} 条重复的日志问题`) } catch (e) { console.warn('合并重复的日志问题失败：', (e as Error).message) } kvSet('issueFp', 2) }

// 「以后再说」到时间了：回到待处理
setInterval(() => {
  const now = Date.now()
  for (const i of all<Issue>('issues')) if (i.status === 'later' && (i.ignoreUntil ?? 0) <= now) save({ ...i, status: 'new', ignoreUntil: undefined, note: '以后再说的时间到了' })
}, 10 * 60_000).unref?.()

/** 员工报一个问题：有同 key 的就加次数，没有就新建；新的严重问题发卡片给主人 */
export function report(emp: Employee, a: { title?: string; key?: string; severity?: string; server?: string; workspace?: string; sample?: string; cause?: string; count?: number; kind?: string; detail?: string }): { issue: Issue; isNew: boolean } {
  const title = String(a.title ?? '').trim().slice(0, 120)
  if (!title) throw new Error('要有标题')
  const key = String(a.key ?? title).trim().slice(0, 200)
  const now = Date.now()
  const n = Math.max(1, Math.round(Number(a.count) || 1))
  const sv = a.server ? all<Server>('servers').find((s) => s.id === a.server || s.name === a.server) : undefined
  const ws = a.workspace ? all<Workspace>('workspaces').find((w) => w.id === a.workspace || w.name === a.workspace) : undefined
  const kind = kindOf(a.kind)
  const detail = a.detail ? String(a.detail).slice(0, 8000) : undefined
  // 同一个问题：同一个项目里同 key（线上问题的 key 本来就带着出错位置，全局对得上就算）
  const old = all<Issue>('issues').find((i) => i.key === key && (!kind || !ws || i.workspace === ws.id))
  if (old) {
    const ch = again(old, now)
    const next = save({ ...old, count: old.count + n, last: now, sample: a.sample ? String(a.sample).slice(0, 4000) : old.sample, cause: a.cause ? String(a.cause).slice(0, 1000) : old.cause, ...(detail ? { detail } : {}), ...ch })
    if (ch.status === 'new' && next.severity === 'high' && (next.kind ?? 'prod') === 'prod') ask(emp, next)
    return { issue: next, isNew: false }
  }
  const issue = save({
    id: uid('is'), title, key, ...(kind && kind !== 'prod' ? { kind } : {}), ...(detail ? { detail } : {}), severity: SEV[String(a.severity ?? '')] ?? 'mid', status: 'new', count: n, first: now, last: now,
    server: sv?.id, workspace: ws?.id, sample: String(a.sample ?? '').slice(0, 4000), cause: a.cause ? String(a.cause).slice(0, 1000) : undefined, reporter: emp.id,
  })
  audit({ via: emp.name, action: 'issue.new', target: title, level: '读', result: '成功', how: `${KIND_ZH[issue.kind ?? 'prod']} · ${SEV_ZH[issue.severity]}` })
  // 只有线上的严重问题发卡片打扰主人；别的记在「待处理」里
  if (issue.severity === 'high' && (issue.kind ?? 'prod') === 'prod') ask(emp, issue)
  return { issue, isNew: true }
}

/** 项目日志扫描扫到的（logwatch.ts）：同一个 key 合并计数；不发卡片（扫描那边自己交给员工、按等级提醒主人）。
 *  reopened：修好了 / 忽略到期后又出现 */
export function recordLog(a: { key: string; title: string; severity: Issue['severity']; server?: string; workspace: string; log: string; sample: string; count: number }): { issue: Issue; isNew: boolean; reopened: boolean } {
  const now = Date.now()
  const old = all<Issue>('issues').find((i) => i.key === a.key)
  if (old) {
    const ch = again(old, now)
    const sev = (['low', 'mid', 'high'] as const).indexOf(a.severity) > (['low', 'mid', 'high'] as const).indexOf(old.severity) ? a.severity : old.severity
    const issue = save({ ...old, count: old.count + a.count, last: now, severity: sev, sample: a.sample || old.sample, ...ch })
    return { issue, isNew: false, reopened: ch.status === 'new' }
  }
  const issue = save({ id: uid('is'), title: a.title.slice(0, 120), key: a.key, severity: a.severity, status: 'new', count: a.count, first: now, last: now, server: a.server, workspace: a.workspace, log: a.log, sample: a.sample.slice(0, 4000), reporter: 'logwatch' })
  audit({ via: '日志扫描', action: 'issue.new', target: issue.title, level: '读', result: '成功', how: SEV_ZH[issue.severity] })
  return { issue, isNew: true, reopened: false }
}

/** 交给员工了（日志扫描一次交几个，合成一条消息发） */
export function markFixing(id: string, fixer: string) {
  const i = get<Issue>('issues', id)
  if (i) save({ ...i, status: 'fixing', fixer })
}
/** 日志扫描交给员工先查（只查不改，查完回到待处理等主人定） */
export function markChecking(id: string, fixer: string) {
  const i = get<Issue>('issues', id)
  if (i) save({ ...i, status: 'checking', fixer })
}

/** 严重问题：发卡片让主人决定 */
function ask(emp: Employee, i: Issue) {
  const card: Card = {
    id: uid('c'), type: 'issue', v: 1, state: 'open', level: 'danger',
    data: { title: `${envOf(i) ? `【${envOf(i)}】` : ''}${i.title}`, tag: i.note ?? '新问题', issueId: i.id, rows: [['环境', envOf(i) || '—'], ['次数', String(i.count)], ['在哪', place(i)], ...(i.cause ? [['可能原因', i.cause]] : [])], sample: i.sample.slice(0, 600) },
    actions: [{ id: 'fix', label: '修复', style: 'primary' }, { id: 'known', label: '已知', style: 'default' }, { id: 'ignore', label: '忽略 7 天', style: 'ghost' }],
  }
  empSays(emp.id, { kind: 'card', card }, `新问题：${i.title}`, true, { type: i.note === '修过以后又出现了' ? 'issue.reopen' : 'issue.new', level: 'critical', key: `issue:${i.id}` })
}

/** 哪个环境（生产 / 测试 / 开发…）：日志扫到的看登记那条日志标的，不然看服务器的环境标签 */
export function envOf(i: Issue): string {
  const w = i.workspace ? get<Workspace>('workspaces', i.workspace) : undefined
  const l = i.log && w?.logWatch?.logs.find((x) => x.id === i.log)
  if (l) return l.env
  return (i.server && get<Server>('servers', i.server)?.env) || ''
}
const place = (i: Issue) => [envOf(i) && `【${envOf(i)}】`, i.server && get<Server>('servers', i.server)?.name, i.workspace && get<Workspace>('workspaces', i.workspace)?.name].filter(Boolean).join(' · ') || '—'

/** 谁来修：指定的 > 用这个项目的员工 > 报问题的员工 */
function fixerOf(i: Issue, want?: string): Employee | undefined {
  const emps = all<Employee>('employees')
  if (want) return emps.find((e) => e.id === want || e.name === want)
  if (i.workspace) { const e = emps.find((x) => x.workspace === i.workspace); if (e) return e }
  return emps.find((e) => e.id === i.reporter)
}

/** 主人（卡片 / 问题清单页）或员工改状态：fix = 交给员工去修 */
/** 交给员工时发过去的一段：标题、在哪、说明、样例、主人补的话 */
function brief(i: Issue, n?: number): string {
  return [
    `${n ? `${n}. ` : ''}【${KIND_ZH[i.kind ?? 'prod']} · ${SEV_ZH[i.severity]}】${i.title}（待处理 ${i.id}）`,
    (i.kind ?? 'prod') === 'prod' ? `在哪：${place(i)}；出现 ${i.count} 次，最近一次 ${new Date(i.last).toLocaleString('zh-CN')}` : i.server ? `在哪：${place(i)}` : '',
    i.cause && i.note?.startsWith('查过了') && `之前查过：${i.note}`,
    i.detail && i.detail.slice(0, 3000),
    i.cause && `可能原因：${i.cause}`,
    i.sample && `样例：\n\`\`\`\n${i.sample.slice(0, 2000)}\n\`\`\``,
  ].filter(Boolean).join('\n')
}
const TAIL = '先查清楚再改；做完用 issue_update 把它标成 fixed，note 写一句做了什么；不打算改的写清楚原因问我；没把握的用 ask_owner 问我。'
/** 先查：只查不改 */
const CHECK_TAIL = '这次只查，不要改：不改代码、不提交、不动服务器上的文件和配置、不改数据库数据（看日志、看代码、只读查库都行）。查清楚原因、影响范围（哪个环境、影响哪些用户 / 数据），给出建议怎么改（有几种方案就写几种，各自的风险）。查完用 issue_update status=checked，cause 写原因、note 写建议，它会回到待处理等主人决定改不改。'

export function act(id: string, action: string, o: { by: string; fixer?: string; note?: string; days?: number; quiet?: boolean } = { by: '主人' }): Issue {
  const i = get<Issue>('issues', id)
  if (!i) throw new Error('没有这个问题')
  let next: Issue = { ...i, ...(o.note ? { note: o.note.slice(0, 500) } : {}) }
  if (action === 'fix') {
    const f = fixerOf(i, o.fixer)
    if (!f) throw new Error(i.reporter === 'web' ? '这是网页自己报的错：在下面「谁来修」里挑一个员工（一般是做网页的那个）' : '没有员工能修：先建一个用这个项目的员工，或者在「谁来修」里挑一个')
    next = { ...next, status: 'fixing', fixer: f.id, ignoreUntil: undefined }
    if (!o.quiet) runner.send(f.id, [`处理这一条待处理：`, brief(i), o.note && `主人说：${o.note}`, TAIL].filter(Boolean).join('\n\n'))
  } else if (action === 'check') {
    const f = fixerOf(i, o.fixer)
    if (!f) throw new Error('没有员工能查：先建一个用这个项目的员工，或者在「交给谁」里挑一个')
    next = { ...next, status: 'checking', fixer: f.id, ignoreUntil: undefined }
    if (!o.quiet) runner.send(f.id, [`先查这一条待处理（只查不改）：`, brief(i), o.note && `主人说：${o.note}`, CHECK_TAIL].filter(Boolean).join('\n\n'))
  } else if (action === 'checked') next = { ...next, status: 'new', note: `查过了：${(o.note ?? '').slice(0, 480) || '原因见上'}` }
  else if (action === 'known') next = { ...next, status: 'known' }
  else if (action === 'ignore') next = { ...next, status: 'ignored', ignoreUntil: Date.now() + 7 * 86400_000 }
  else if (action === 'drop') next = { ...next, status: 'ignored', ignoreUntil: undefined } // 不用修：同样的问题以后不再回来
  else if (action === 'later') next = { ...next, status: 'later', ignoreUntil: Date.now() + Math.max(1, Math.min(Number(o.days) || 7, 365)) * 86400_000 }
  else if (action === 'fixed') next = { ...next, status: 'fixed', ignoreUntil: undefined }
  else if (action === 'reopen') next = { ...next, status: 'new', ignoreUntil: undefined }
  else throw new Error('不认识的操作')
  audit({ via: o.by, action: `issue.${action}`, target: i.title, level: '写', result: '成功', how: o.by === '主人' ? '本人' : '员工' })
  // 在问题清单页 / 员工那边处理了：聊天里这个问题还开着的卡片一起收起（红点跟着消）
  if (action !== 'reopen') closeCards(i.id, `${o.by === '主人' ? '你' : o.by}${ACT_ZH[action] ?? '处理了'}`)
  // 有人管了（修 / 已知 / 忽略 / 修好）：这件事的追着响停下；修好了算恢复，下次再出现马上提醒
  if (action !== 'reopen') notifySafe({ type: 'issue.new', key: `issue:${i.id}`, title: i.title, silent: true })
  return save(next)
}
const ACT_ZH: Record<string, string> = { check: '交给员工先查了', checked: '查过了，等你决定', fix: '交给员工去修了', known: '标成已知', ignore: '忽略 7 天', drop: '标成不用修', later: '放到以后再说', fixed: '标成已修好' }

/** 一次处理好几条：交给员工的按员工合成一条消息（不然一条一条发过去，员工一轮只看得到第一条） */
export function batch(ids: string[], action: string, o: { by: string; fixer?: string; note?: string; days?: number }): { done: number; sent: string[] } {
  const items = ids.map((id) => get<Issue>('issues', id)).filter((x): x is Issue => !!x)
  if (!items.length) throw new Error('没选中要处理的')
  if (action !== 'fix' && action !== 'check') { for (const i of items) act(i.id, action, o); return { done: items.length, sent: [] } }
  const by = new Map<string, Issue[]>()
  for (const i of items) {
    const f = fixerOf(i, o.fixer)
    if (!f) throw new Error(`「${i.title}」没有员工能修：先在「交给谁」里挑一个`)
    by.set(f.id, [...(by.get(f.id) ?? []), i])
  }
  for (const [fid, list] of by) {
    for (const i of list) act(i.id, action, { ...o, fixer: fid, quiet: true })
    runner.send(fid, [action === 'check' ? `先查这 ${list.length} 条待处理（只查不改，一条一条来，每查完一条就标一条）：` : `处理这 ${list.length} 条待处理（一条一条来，每做完一条就标一条）：`, ...list.map((i, k) => brief(i, k + 1)), o.note && `主人说：${o.note}`, action === 'check' ? CHECK_TAIL : TAIL].filter(Boolean).join('\n\n'))
  }
  return { done: items.length, sent: [...by.keys()].map((id) => get<Employee>('employees', id)?.name ?? id) }
}
function closeCards(issueId: string, result: string) {
  const rows = db.prepare(`SELECT id, data FROM messages WHERE data LIKE ? AND data LIKE '%"state":"open"%'`).all(`%"issueId":"${issueId}"%`) as { id: string; data: string }[]
  for (const r of rows) {
    const m = JSON.parse(r.data) as Message
    if (m.card?.state === 'open' && m.card.data?.issueId === issueId) patchMsg(r.id, { card: { ...m.card, state: 'done', result } })
  }
}

/** 员工改问题（修好了、补原因） */
export function update(emp: Employee, a: { id?: string; status?: string; cause?: string; note?: string }): Issue {
  const i = get<Issue>('issues', String(a.id ?? ''))
  if (!i) throw new Error('没有这个问题（用 issue_list 看）')
  if (a.cause) save({ ...i, cause: String(a.cause).slice(0, 1000) })
  // 先查的查完了：status=checked（或者在查的只给了原因）→ 回到待处理，带着原因和建议等主人定
  if (a.status === 'checked' || (i.status === 'checking' && a.cause && !a.status)) return act(i.id, 'checked', { by: emp.name, note: a.note })
  if (a.status && a.status !== i.status) return act(i.id, a.status === 'new' ? 'reopen' : String(a.status), { by: emp.name, note: a.note })
  return a.note ? save({ ...get<Issue>('issues', i.id)!, note: String(a.note).slice(0, 500) }) : get<Issue>('issues', i.id)!
}

export const summary = (i: Issue) => ({ id: i.id, kind: i.kind ?? 'prod', env: envOf(i) || undefined, title: i.title, status: i.status, severity: i.severity, count: i.count, where: place(i), last: new Date(i.last).toLocaleString('zh-CN'), detail: i.detail?.slice(0, 300), cause: i.cause, note: i.note, ...(i.status === 'later' && i.ignoreUntil ? { until: new Date(i.ignoreUntil).toLocaleString('zh-CN') } : {}) })
