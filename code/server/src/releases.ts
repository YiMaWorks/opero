// 发布：项目的发布环境（Workspace.deploys）一次一次地发，每次一条记录（coll releases），网页「发布」能看、能回滚。
//   编译（build.ts：云效 / GitHub Actions / 自己的服务器，产物约定 out/ + SHA256SUMS / VERSION / COMMIT）→ 拿到 Opero 这台、核对 SHA256
//   → 发到环境的每台服务器（Agent 从 Opero 拿，带 sha256；派活本身有 Opero 的签名，Agent 只认它）→ 解开 → 签名（apk / aab，可选）
//   → 部署：包里有部署脚本就 bash <脚本> <包目录> <发布编号>（OPERO_DIR = KL_DIR = 部署目录），没有就跑环境的部署命令，都没有就把产物复制进部署目录
//   → 检查（可选，在那台 curl 一个地址）。部署或检查失败：用上一个成功版本留着的包重新部署（自动回滚）。
//   部署目录必须是那台服务器「目录」里登记成「能部署」的（server.dirs）。每台留最近 keep 个成功版本的包，回滚不用重新编。
//   没设编译：只在每台跑部署命令（OPERO_REF = 远端最新提交），适合 git pull 型的项目。
//   员工发的：聊天里一张卡片跟着更新；环境设成「员工直接发」的失败了，把原因发回给员工接着修，3 小时内最多 3 次。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { cfg } from './config.ts'
import { all, get, kvGet, kvSet, put, uid } from './db.ts'
import { emit } from './bus.ts'
import * as projconfig from './projconfig.ts'
import { notifySafe } from './notifyhub.ts'
import { audit, empSays, patchMsg, system } from './chat.ts'
import { execOnEnv } from './ssh.ts'
import { git, q } from './git.ts'
import { scrub } from './vault.ts'
import { fillSecrets } from './secrets.ts'
import { signDir } from './signing.ts'
import * as build from './build.ts'
import * as agents from './agents.ts'
import * as hosts from './hosts.ts'
import * as runner from './runner.ts'
import type { Card, CardAction, Deploy, Employee, Release, ReleaseStep, Server, Workspace } from './types.ts'
import { deployProtected, isProtected } from './env.ts'
import * as packages from './packages.ts'
import * as version from './version.ts'

const STEP_K: Record<ReleaseStep['k'], string> = { build: '编译', checkout: '核对产物', transfer: '发到服务器', sign: '签名', deploy: '部署', health: '检查', rollback: '退回上一版', store: '存进安装包' }
const save = (r: Release) => { put('releases', r); emit({ t: 'put', coll: 'releases', item: r }); return r }
export const list = (o: { ws?: string; limit?: number } = {}) => all<Release>('releases').filter((r) => !o.ws || r.ws === o.ws).sort((a, b) => b.started - a.started).slice(0, o.limit ?? 100)
const slug = (s: string) => s.replace(/[^\w.-]+/g, '-').slice(0, 60)
const hostOf = (serverId: string) => (serverId === 'local' ? hosts.LOCAL : serverId)
const pkgOn = (serverId: string, w: Workspace, rid: string) => path.posix.join(hosts.workRoot(hostOf(serverId)), 'releases', slug(w.name), rid)
export const serversOf = (d: Deploy) => (d.servers?.length ? d.servers : [])

// ---------- 产物在服务器之间搬：key → 谁能传 / 谁能拿、放哪（api.ts 的 /api/agent/blob/:key 用） ----------
const pulls = new Map<string, { to: string; file: string; exp: number }>()
/** 让某台服务器的 Agent 来拿 Opero 这台的一个文件（安装包发给员工也用它）：登记一个一次性的口令 */
export function allowPull(key: string, serverId: string, file: string) { pulls.set(key, { to: serverId, file, exp: Date.now() + 2 * 3600_000 }) }
export const forgetPull = (key: string) => pulls.delete(key)
export function blobAllowed(key: string, serverId: string, dir: 'push' | 'pull'): string | null {
  if (!/^[\w-]+$/.test(key)) return null
  if (dir === 'pull') { const k = pulls.get(key); return k && k.exp > Date.now() && k.to === serverId ? k.file : null }
  const k = build.pendingBlobs.get(key)
  return k && k.exp > Date.now() && k.from === serverId ? k.file : null
}

// Opero 重启时还在发的：后台跑的步骤已经断了，标成失败，写清楚断在哪一步；卡片上给「重新发布」「回滚」，告诉发的人
const STOPPED = all<Release>('releases').filter((x) => x.status === 'running')
for (const r of STOPPED) {
  const at = r.steps.find((s) => s.s === 'running') ?? r.steps.find((s) => s.s === 'pending')
  const half = at && ['transfer', 'sign', 'deploy', 'health', 'rollback'].includes(at.k)
  put('releases', { ...r, status: 'failed', ended: Date.now(), interrupted: true, kept: false,
    error: `Opero 重启了，这次发布断在「${at ? STEP_K[at.k] : '开头'}」${half ? '：线上可能只发了一半，看一下线上，再重新发布或者回滚' : '：线上没动，重新发布就行'}`,
    steps: r.steps.map((s) => (s.s === 'running' ? { ...s, s: 'failed' as const, msg: 'Opero 重启，断了' } : s.s === 'pending' ? { ...s, s: 'skipped' as const } : s)) })
}
// 重启后等别的模块起来，再更新卡片、发提醒（模块加载时聊天、提醒还没准备好）
if (STOPPED.length) setTimeout(() => {
  for (const r0 of STOPPED) {
    const r = get<Release>('releases', r0.id)
    const w = r && get<Workspace>('workspaces', r.ws)
    if (!r || !w) continue
    if (r.msgId) patchMsg(r.msgId, { card: card(r, w) })
    notifySafe({ type: 'release.failed', key: `release:${w.id}:${r.target}`, title: `发布被打断：${w.name} → ${r.targetName}`, body: (r.error ?? '').slice(0, 120), route: r.sid ? `chat/${r.sid}` : `workspace/${w.id}`, project: w.id })
    if (r.emp && r.sid) system(r.sid, `${r.error}。卡片上可以「重新发布」或「回滚」`)
  }
}, 5000).unref?.()

const targetName = (w: Workspace, id: string) => (w.deploys ?? []).find((x) => x.id === id)?.name ?? id
export const running = (ws: string, target: string) => all<Release>('releases').some((r) => r.ws === ws && r.target === target && r.status === 'running')

/** 部署目录能不能用：那台服务器「目录」里登记成「能部署」的（自己或它下面） */
export function dirAllowed(sv: Server, dir: string): boolean {
  const d = dir.replace(/\/+$/, '')
  return (sv.dirs ?? []).some((x) => x.mode === 'deploy' && (d === x.path.replace(/\/+$/, '') || d.startsWith(x.path.replace(/\/+$/, '') + '/')))
}

// ---------- 分支、冻结窗口、用别处的包 ----------
export const BRANCH_RE = /^[\w][\w./-]{0,199}$/
const glob = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
/** 这个目标能发哪些分支：设了就是设的；没设 = 生产只能发项目分支，别的环境不限（null） */
export function branchRule(w: Workspace, d: Deploy): string[] | null {
  if (d.branches?.length) return d.branches
  return deployProtected(d, (id) => get<Server>('servers', id)) ? [w.branch || 'master'] : null
}
export function branchAllowed(w: Workspace, d: Deploy, branch: string): boolean {
  const rule = branchRule(w, d)
  return !rule || rule.some((p) => glob(p).test(branch))
}
/** 现在在不在冻结窗口里 */
export function frozen(d: Deploy, now = Date.now()) { return (d.freeze ?? []).find((f) => f.from <= now && now < f.to) }
const fmt = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false })
export const freezeText = (f: { from: number; to: number; note?: string }) => `${fmt(f.from)} ～ ${fmt(f.to)}${f.note ? `（${f.note}）` : ''}`
export class FrozenError extends Error { frozen = true }
/** 能拿来发这个目标的别处的包：发成功的、编的是同一个组件、包还在（Opero 这台留着或者服务器上留着）；设了 promoteFrom 只要那个目标的 */
export function promotable(w: Workspace, d: Deploy): Release[] {
  const b = build.buildForDeploy(w, d)
  if (!b) return []
  return all<Release>('releases')
    .filter((x) => x.ws === w.id && x.target !== d.id && x.status === 'success' && !x.rollbackOf && x.build === b.name && (x.art || x.kept) && (!d.promoteFrom || x.target === d.promoteFrom) && branchAllowed(w, d, x.branch ?? w.branch))
    .sort((a, b2) => b2.started - a.started).slice(0, 20)
}
/** from 写的是什么：发布编号，或者目标名 / 编号（= 那个目标现在线上那一份） */
export function resolveFrom(w: Workspace, d: Deploy, from: string): Release {
  const k = from.trim()
  const byId = get<Release>('releases', k)
  if (byId && byId.ws === w.id) return byId
  const t = (w.deploys ?? []).find((x) => x.id === k || x.name === k)
  if (!t) throw new Error(`from 写发布编号或者发布目标名字（比如 uat）：「${k}」都不是`)
  const online = all<Release>('releases').filter((x) => x.ws === w.id && x.target === t.id && x.status === 'success').sort((a, b) => b.started - a.started)[0]
  if (!online) throw new Error(`「${t.name}」还没发成功过，没有能拿来用的包`)
  return online
}

/** 开始一次发布（或回滚）：马上返回记录，后面的步骤在后台跑。
 *  branch：从哪个分支编（必填，回滚 / from 用那次的）；from：用别的发布的包，不重新编；force：冻结窗口里也发（主人本人） */
export function start(w: Workspace, targetId: string, o: { by: string; emp?: Employee; sid?: string; note?: string; rollbackOf?: Release; branch?: string; from?: Release; force?: boolean }): Release {
  const d = (w.deploys ?? []).find((x) => x.id === targetId)
  if (!d) throw new Error('没有这个发布环境')
  const svs = serversOf(d).map((id) => get<Server>('servers', id))
  if (d.package) {
    // 存进安装包：不发到服务器；要有编译组件，不能回滚（每格只留最新）
    if (o.rollbackOf) throw new Error('存进安装包的环境不能回滚：安装包每一格只留最新一个，要旧版就重新编一次那个提交')
  } else if (!svs.length || svs.some((x) => !x)) throw new Error('发布环境的服务器不在了')
  if (running(w.id, d.id)) throw new Error(`「${w.name} → ${d.name}」正在发，等它发完`)
  if (d.dir) for (const sv of svs) if (!dirAllowed(sv!, d.dir)) throw new Error(`「${sv!.name}」没把 ${d.dir} 登记成「能部署」的目录：到服务器详情「目录」里加`)
  const rb = o.rollbackOf
  const b = build.buildForDeploy(w, d) // 发哪个编译组件（没选 / 删了会报清楚）
  if (d.package && !b) throw new Error(`「${d.name}」是存进安装包的：要选一个编译组件（编出 apk / ipa / msix 这些的）`)
  // 用别处的包：同一个组件、发成功过、包还在；设了 promoteFrom 的只能这样发
  const from = rb ? undefined : o.from
  if (from) {
    if (!b) throw new Error(`「${d.name}」不编译（只跑部署命令），没有包可以拿来用`)
    if (from.ws !== w.id || from.status !== 'success') throw new Error('要用的那次发布不是这个项目的，或者没发成功')
    if (from.build !== b.name) throw new Error(`那次发的是「${from.build ?? '不编译'}」，这个目标发的是「${b.name}」，不是同一个东西`)
    if (!from.art && !from.kept) throw new Error(`${from.targetName} ${from.version} 的包已经清掉了：从分支重新发`)
    if (d.promoteFrom && from.target !== d.promoteFrom) throw new Error(`「${d.name}」只能发「${targetName(w, d.promoteFrom)}」发成功过的包`)
  } else if (!rb && d.promoteFrom) throw new Error(`「${d.name}」只能发「${targetName(w, d.promoteFrom)}」验证过的包，不从分支现编：发的时候选那边的哪一次（from）`)
  // 分支：必须选（回滚、用别处的包 = 那次的分支）
  const branch = rb ? (rb.branch ?? w.branch) : from ? (from.branch ?? w.branch) : String(o.branch ?? '').trim()
  if (!rb && !from) {
    if (!branch) throw new Error(`发哪个分支？${branchRule(w, d) ? `「${d.name}」能发：${branchRule(w, d)!.join('、')}` : '要选一个分支'}`)
    if (!BRANCH_RE.test(branch) || branch.includes('..')) throw new Error(`分支名不对：${branch}`)
  }
  if (!rb && !branchAllowed(w, d, branch)) throw new Error(`「${d.name}」不能发分支 ${branch}：只能发 ${branchRule(w, d)!.join('、')}`)
  // 冻结窗口：回滚不拦；主人本人可以硬发（force）
  const fz = rb || o.force ? undefined : frozen(d)
  if (fz) throw new FrozenError(`「${w.name} → ${d.name}」在冻结窗口里：${freezeText(fz)}`)
  const reuse = !!(rb && (rb.kept || !b)) // 没编译的（命令型）回滚 = 用那个提交再跑一次部署命令
  const steps: ReleaseStep[] = d.package
    ? [{ k: 'build', s: 'pending' }, { k: 'checkout', s: 'pending' }, ...(d.sign ? [{ k: 'sign' as const, s: 'pending' as const }] : []), { k: 'store', s: 'pending' }]
    : reuse
    ? [{ k: 'deploy', s: 'pending' }, ...(d.health ? [{ k: 'health' as const, s: 'pending' as const }] : [])]
    : [
        { k: 'build', s: b && !from ? 'pending' : 'skipped' },
        { k: 'checkout', s: b ? 'pending' : 'skipped' },
        { k: 'transfer', s: b ? 'pending' : 'skipped' },
        { k: 'sign', s: b && d.sign ? 'pending' : 'skipped' },
        { k: 'deploy', s: 'pending' },
        { k: 'health', s: d.health ? 'pending' : 'skipped' },
      ]
  const r: Release = {
    id: uid('rl'), ws: w.id, target: d.id, targetName: d.name, build: b?.name, version: rb ? rb.version : from ? from.version : '', sha: rb ? rb.sha : from ? from.sha : '', status: 'running', steps,
    branch: branch || undefined, ...(from ? { from: from.id, fromLabel: `${from.targetName} ${from.version}` } : {}),
    note: o.note?.slice(0, 500), by: o.by, emp: o.emp?.id, sid: o.sid, rollbackOf: rb?.id, started: Date.now(), servers: serversOf(d),
  }
  save(r)
  if (o.emp) {
    const m = empSays(o.emp.id, { kind: 'card', card: card(r, w) }, `发布 ${w.name} → ${d.name}`)
    r.msgId = m.id
    save(r)
  }
  audit({ via: o.by, action: rb ? 'release.rollback' : 'release.start', target: `${w.name} → ${d.name}${rb ? `（回滚到 ${rb.version}）` : from ? `（用 ${r.fromLabel} 的包）` : `（分支 ${branch}）`}`, level: '危险', result: '成功', how: [o.force && frozen(d) ? '冻结窗口里主人本人发的' : '', o.note ?? ''].filter(Boolean).join('；') })
  run(r, w, d, reuse ? rb : undefined, from).catch((e) => finish(r, w, d, false, (e as Error).message))
  return r
}

const STEP_NAME: Record<ReleaseStep['k'], string> = { build: '编译', checkout: '核对产物', transfer: '发到服务器', sign: '签名', deploy: '部署', health: '检查', rollback: '退回上一版', store: '存进安装包' }
const MARK: Record<ReleaseStep['s'], string> = { pending: '…', running: '进行中', done: '✓', failed: '✗', skipped: '—' }
/** 聊天里的发布卡片（内核类型 release，规范见 docs/规范/表单与卡片.md「发布卡片」）：
 *  data.rel 有值 = 新版：环境、版本、每一步的状态和用时（附上次成功时这一步用了多久当估计）、失败原因和日志、下一步按钮。
 *  title / tag / rows / url 是给还不认识它的端（老版本 App）照通用卡片画的。 */
export function card(r: Release, w: Workspace): Card {
  const d = (w.deploys ?? []).find((x) => x.id === r.target)
  const svs = (r.servers ?? (d ? serversOf(d) : [])).map((id) => get<Server>('servers', id)).filter((x): x is Server => !!x)
  const prod = d ? deployProtected(d, (id) => get<Server>('servers', id)) : svs.some((x) => isProtected(x))
  const env = d?.env || [...new Set(svs.map((x) => x.env).filter(Boolean))].join(' / ')
  const same = all<Release>('releases').filter((x) => x.ws === r.ws && x.target === r.target && x.id !== r.id).sort((a, b) => b.started - a.started)
  // 估计：上次成功（不算回滚）的那次每一步用了多久
  const est = estimate(same.filter((x) => x.status === 'success' && !x.rollbackOf && x.started < r.started).slice(0, 5))
  // 成功了能回滚到的：这次之前最近一个成功、包还留着（或者不用编译）的版本
  // 被 Opero 重启打断的：线上可能只发了一半，也给「回滚到」上一个成功的
  const back = r.status === 'success' || r.interrupted ? same.find((x) => x.status === 'success' && x.started < r.started && (r.interrupted || x.version !== r.version) && (x.kept || !r.build)) : undefined
  const autoFix = r.status === 'failed' && !!r.emp && (d?.ai ?? 'ask') === 'auto' && !r.rollbackOf
  // 显示的版本号：老记录只存了提交号的，从产物文件名里认（0.30.0 比 c0b6caa 好认）
  const shown = (x: Release) => (version.shaLike(x.version) && version.fromFileName(x.pkgName)) || x.version
  const err = (r.error ?? '').trim()
  const nl = err.indexOf('\n')
  const actions: CardAction[] = [
    ...(r.status === 'failed' && r.emp && !autoFix ? [{ id: 'rel:fix', label: '让员工修', style: 'primary' as const }] : []),
    ...(r.status === 'failed' ? [{ id: 'rel:retry', label: '重新发布', style: (r.emp && !autoFix ? 'default' : 'primary') as CardAction['style'] }] : []),
    ...(back ? [{ id: `rel:rollback:${back.id}`, label: `回滚到 ${shown(back)}`, style: 'default' as const }] : []),
    { id: 'rel:view', label: '看详情', style: 'ghost', panel: 'release', args: { id: r.id } },
  ]
  return {
    id: `c-${r.id}`, type: 'release', v: 1, state: r.status === 'running' ? 'open' : 'done', level: r.status === 'failed' ? 'danger' : 'info',
    data: {
      rel: r.id, ws: w.id, app: w.name, target: r.targetName, env, prod, rollback: !!r.rollbackOf, comp: r.build ?? '',
      version: shown(r), sha: r.sha, note: r.note ?? '', by: r.by, status: r.status, started: r.started, ended: r.ended ?? 0, branch: r.branch ?? '', from: r.fromLabel ?? '',
      steps: r.steps.filter((s) => s.s !== 'skipped').map((s) => ({ k: s.k, label: STEP_NAME[s.k], s: s.s, msg: s.msg ?? '', t0: s.t0 ?? 0, t1: s.t1 ?? 0, est: est[s.k] ?? 0 })),
      url: r.buildUrl ?? '', servers: svs.map((x) => x.name),
      reason: nl > 0 ? err.slice(0, nl) : err.slice(0, 400), log: nl > 0 ? err.slice(nl + 1).split('\n').slice(0, 45).join('\n') : '',
      autoFix, back: back ? shown(back) : '', pkg: d?.package ? `${packages.PLATFORMS[d.package.platform].label} · ${packages.CHANNELS[d.package.channel]}` : '',
      // 老版本端照通用卡片画
      title: `发布 ${w.name} → ${r.targetName}${r.rollbackOf ? '（回滚）' : ''}`, tag: r.status === 'running' ? '发布中' : r.status === 'success' ? '发布成功' : '发布失败',
      rows: [...(r.build ? [['编译组件', r.build]] : []), ...(r.fromLabel ? [['用的包', `${r.fromLabel}（提交 ${r.sha.slice(0, 7)}）`]] : r.branch ? [['分支', r.branch]] : []), ['版本', shown(r) || '…'], ...r.steps.filter((s) => s.s !== 'skipped').map((s) => [STEP_NAME[s.k], `${MARK[s.s]}${s.msg ? ' ' + s.msg : ''}`]), ...(r.error ? [['原因', r.error.slice(0, 300)]] : [])],
    },
    actions, result: null,
  }
}
/** 发布卡片上的按钮：让员工修 / 重新发布 / 回滚（「看详情」是网页自己打开发布详情，不到这里） */
export function cardAct(r: Release, actId: string, by: string): string {
  const w = get<Workspace>('workspaces', r.ws)
  const d = w?.deploys?.find((x) => x.id === r.target)
  if (!w || !d) throw new Error('这个项目或发布环境已经没了')
  if (actId === 'rel:fix') {
    if (!r.emp) throw new Error('这次不是员工发的，没人接着修：点「重新发布」或者交给项目的员工')
    runner.send(r.emp, [`发布 ${w.name} → ${d.name}${r.version ? `（${r.version}）` : ''} 失败了，主人让你修。`, `原因：${(r.error ?? '').slice(0, 1500)}`,
      '先找到原因（build_status / release_status 看日志），改好提交推送，build_try 编通后再 release_publish 发一次，发完告诉主人结果。'].join('\n\n'))
    return '已交给员工去修'
  }
  if (actId === 'rel:retry') {
    const emp = r.emp ? get<Employee>('employees', r.emp) : undefined
    const from = r.from ? get<Release>('releases', r.from) : undefined
    if (r.from && !from) throw new Error('这次用的那份包的记录已经没了：重新选一下发什么')
    const n = r.rollbackOf
      ? start(w, d.id, { by, emp, sid: r.sid, rollbackOf: get<Release>('releases', r.rollbackOf) ?? (() => { throw new Error('要回滚到的那个版本不在了') })(), note: r.note })
      : start(w, d.id, { by, emp, sid: r.sid, note: r.note, branch: r.branch ?? w.branch, from }) // 冻结窗口里不让从卡片一点就重发：在发布弹窗里确认了再发
    return `已重新发布（${n.id}）`
  }
  if (actId.startsWith('rel:rollback:')) {
    const to = get<Release>('releases', actId.slice('rel:rollback:'.length))
    if (!to || to.status !== 'success') throw new Error('要回滚到的那个版本不在了')
    const emp = r.emp ? get<Employee>('employees', r.emp) : undefined
    start(w, d.id, { by, emp, sid: r.sid, rollbackOf: to, note: `回滚到 ${to.version}` })
    return `已开始回滚到 ${to.version}`
  }
  throw new Error('不认识的按钮')
}

function step(r: Release, w: Workspace, k: ReleaseStep['k'], s: ReleaseStep['s'], msg?: string) {
  const st = r.steps.find((x) => x.k === k) ?? (r.steps.push({ k, s: 'pending' }), r.steps[r.steps.length - 1])
  st.s = s
  if (msg !== undefined) st.msg = msg.slice(0, 200)
  if (s === 'running') st.t0 = Date.now()
  if (s === 'done' || s === 'failed') st.t1 = Date.now()
  save(r)
  if (r.msgId) patchMsg(r.msgId, { card: card(r, w) })
}
const tail = (s: string, n = 8000) => (s.length > n ? '…' + s.slice(-n) : s)
const addTail = (r: Release, head: string, out: string) => { r.tail = tail(`${r.tail ? r.tail + '\n\n' : ''}—— ${head} ——\n${out}`) }

/** 每一步大概要多久：最近几次成功（不算回滚）的中位数。编译里秒完的（同一个提交编过、流水线命中缓存）不算，
 *  除非全都是秒完的——不然上次碰巧命中缓存，这次就会显示「约 1 秒」（主人 2026-11-28 看到的） */
export function estimate(oks: Pick<Release, 'steps'>[]): Partial<Record<ReleaseStep['k'], number>> {
  const by: Partial<Record<ReleaseStep['k'], number[]>> = {}
  for (const r of oks) for (const s of r.steps) if (s.t0 && s.t1 && s.s === 'done') (by[s.k] ??= []).push(s.t1 - s.t0)
  const est: Partial<Record<ReleaseStep['k'], number>> = {}
  for (const [k, l0] of Object.entries(by) as [ReleaseStep['k'], number[]][]) {
    const real = k === 'build' ? l0.filter((x) => x >= 3000) : l0
    const l = (real.length ? real : l0).sort((a, b) => a - b)
    est[k] = l[Math.floor((l.length - 1) / 2)]
  }
  return est
}

/** 产物里挑要发的那个文件（*.tgz / *.apk / 文件名） */
function pickFile(files: string[], pattern: string): string | undefined {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
  return files.find((f) => re.test(f))
}

/** 远端分支最新的提交 */
async function headOf(w: Workspace, branch: string): Promise<string> {
  const lr = await git(['ls-remote', w.repo, `refs/heads/${branch}`], { cred: w.credential, timeoutMs: 60_000 })
  const sha = lr.out.split(/\s+/)[0]
  if (lr.code !== 0) throw new Error(`拿不到远端分支 ${branch} 的最新提交：${lr.out.slice(-200)}`)
  if (!/^[0-9a-f]{7,40}$/.test(sha ?? '')) throw new Error(`远端没有分支 ${branch}`)
  return sha
}

async function run(r: Release, w: Workspace, d: Deploy, reuse?: Release, from?: Release) {
  const svs = serversOf(d).map((id) => get<Server>('servers', id)!)
  const b = build.buildForDeploy(w, d)
  const branch = r.branch || w.branch
  let pkgName = ''
  if (reuse) {
    // 回滚：每台用留着的包，不重新编
    r.version = reuse.version
    r.sha = reuse.sha
    pkgName = reuse.pkgName ?? ''
    save(r)
  } else if (b) {
    let dir: string
    if (from) {
      // 用别处发成功过的那一份包（同一个提交只编一次）：Opero 这台留着就直接用，没有就从那边的服务器拿回来
      step(r, w, 'checkout', 'running', `拿 ${r.fromLabel} 的包`)
      try { dir = await artifactOf(from, w, r.id) } catch (e) { step(r, w, 'checkout', 'failed', (e as Error).message.slice(0, 200)); throw e }
      pkgName = from.pkgName ?? ''
      if (!pkgName || !fs.existsSync(path.join(dir, pkgName))) { step(r, w, 'checkout', 'failed', '包不在了'); throw new Error(`${r.fromLabel} 的包里找不到 ${pkgName || '要发的文件'}：从分支重新发`) }
      r.pkgName = pkgName
      step(r, w, 'checkout', 'done', `用 ${r.fromLabel} 的包（提交 ${r.sha.slice(0, 7)}），没重新编`)
    } else {
      // 编译（选的分支远端最新的提交）
      const sha = await headOf(w, branch)
      r.sha = sha
      save(r)
      step(r, w, 'build', 'running', `${build.providerName(b)} · ${branch}`)
      let res: build.BuildRun
      try {
        res = await build.run(w, b, r.id, sha, (msg) => step(r, w, 'build', 'running', msg), branch)
      } catch (e) {
        step(r, w, 'build', 'failed', (e as Error).message.split('\n')[0])
        throw e
      }
      dir = res.dir
      const blog = path.join(res.dir, 'BUILD.log')
      if (fs.existsSync(blog)) addTail(r, '编译', fs.readFileSync(blog, 'utf8'))
      r.version = res.version || `${sha.slice(0, 7)}`
      if (res.commit) r.sha = res.commit
      step(r, w, 'build', 'done')
      // 核对 + 挑包
      step(r, w, 'checkout', 'running')
      pkgName = pickFile(res.files, build.fileOf(b)) ?? ''
      if (!pkgName) { step(r, w, 'checkout', 'failed', `没有 ${build.fileOf(b)}`); throw new Error(`产物里没有 ${build.fileOf(b)}（有：${res.files.join('、')}）`) }
      r.pkgName = pkgName
      // 编译设置没配版本号文件时 res.version 是提交号：从产物文件名 / 仓库里认出真正的版本号（卡片上给主人看 0.30.0，不是 c0b6caa）
      if (version.shaLike(r.version)) { r.version = await version.decide({ built: res.version, pkgName, w, sha: r.sha }); save(r) }
      step(r, w, 'checkout', 'done', `${pkgName} · SHA256 对上了`)
      keepArtifact(r, dir) // Opero 这台留一份：别的环境（生产）能直接发这一份
    }
    const res = { dir }
    if (d.package) return toPackage(r, w, d, res.dir, pkgName)
    // 发到每台服务器、解开
    step(r, w, 'transfer', 'running')
    const file = path.join(res.dir, pkgName)
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    for (const sv of svs) {
      const m = await sendTo(sv, w, r.id, file, pkgName, sha256)
      if (!m.ok) { step(r, w, 'transfer', 'failed', `${sv.name}：${m.msg}`); throw new Error(`发到 ${sv.name} 失败：${m.msg}`) }
    }
    step(r, w, 'transfer', 'done', svs.map((x) => x.name).join('、'))
    fs.rmSync(res.dir, { recursive: true, force: true })
    // 签名（apk / aab）
    if (d.sign) {
      step(r, w, 'sign', 'running')
      for (const sv of svs) {
        const s = await signDir(sv, path.posix.join(pkgOn(sv.id, w, r.id), 'pkg'), d.sign)
        if (!s.ok) { step(r, w, 'sign', 'failed', `${sv.name}：${s.msg}`); throw new Error(`签名失败（${sv.name}）：${s.msg}`) }
        step(r, w, 'sign', 'running', s.msg)
      }
      step(r, w, 'sign', 'done')
    }
  } else {
    r.sha = await headOf(w, branch)
    r.version = await version.decide({ w, sha: r.sha })
    save(r)
  }

  // 部署（每台）
  step(r, w, 'deploy', 'running')
  for (const sv of svs) {
    const res = await deployOn(sv, w, d, r, reuse ? reuse.id : r.id)
    addTail(r, `部署 ${sv.name}`, res.out)
    if (!res.ok) { step(r, w, 'deploy', 'failed', `${sv.name} 退出码 ${res.code}`); return fail(r, w, d, `部署失败（${sv.name}，退出码 ${res.code}）：${res.out.slice(-400)}`) }
  }
  r.kept = !!b || !!reuse
  step(r, w, 'deploy', 'done', svs.map((x) => x.name).join('、'))
  // 检查（每台）
  if (d.health) {
    step(r, w, 'health', 'running')
    for (const sv of svs) {
      const h = await health(sv, d.health)
      if (!h.ok) { step(r, w, 'health', 'failed', `${sv.name} HTTP ${h.code}`); return fail(r, w, d, `发完检查 ${d.health} 不通过（${sv.name}：${h.code}）`) }
    }
    step(r, w, 'health', 'done')
  }
  finish(r, w, d, true)
}

// ---------- 编出来的包在 Opero 这台留几份（data/artifacts/<发布编号>），别的环境能直接拿去发，不用重新编 ----------
const ART_KEEP = 5 // 每个项目的每个编译组件留最近几次发成功的
const artDir = (rid: string) => path.join(cfg.data, 'artifacts', rid)
function keepArtifact(r: Release, dir: string) {
  try {
    fs.cpSync(dir, artDir(r.id), { recursive: true, filter: (f) => path.basename(f) !== 'BUILD.log' })
    r.art = true
    save(r)
  } catch { fs.rmSync(artDir(r.id), { recursive: true, force: true }) } // 盘满之类：不留就是了，不影响这次发布
}
/** 发成功后：同一个组件只留最近 ART_KEEP 份；记录没了 / 不算留着的目录顺手清掉 */
function pruneArtifacts(w: Workspace, buildName?: string) {
  const mine = all<Release>('releases').filter((x) => x.ws === w.id && x.build === buildName && x.art && x.status === 'success').sort((a, b) => b.started - a.started)
  for (const old of mine.slice(ART_KEEP)) { fs.rmSync(artDir(old.id), { recursive: true, force: true }); save({ ...old, art: false }) }
  const root = path.join(cfg.data, 'artifacts')
  for (const id of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const x = get<Release>('releases', id)
    if (!x || (!x.art && x.status !== 'running')) fs.rmSync(path.join(root, id), { recursive: true, force: true })
  }
}
/** 拿那次发布的包放到这次的产物目录（data/releases/<rid>）：Opero 这台留着就拷，没有就从那边服务器上拿回来 */
async function artifactOf(from: Release, w: Workspace, rid: string): Promise<string> {
  const dst = path.join(cfg.data, 'releases', rid)
  fs.rmSync(dst, { recursive: true, force: true })
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 })
  if (from.art && fs.existsSync(artDir(from.id))) { fs.cpSync(artDir(from.id), dst, { recursive: true }); return dst }
  const name = from.pkgName
  if (!from.kept || !name) throw new Error(`${from.targetName} ${from.version} 的包已经清掉了（Opero 这台每个组件只留最近 ${ART_KEEP} 次的）：从分支重新发`)
  const errs: string[] = []
  for (const sid of from.servers ?? []) {
    const sv = get<Server>('servers', sid)
    if (!sv) continue
    const pkg = path.posix.join(pkgOn(sid, w, from.id), 'pkg')
    // tgz 发过去时已经解开了：在那边重新打一个；别的（jar / apk…）原样拿
    const tgz = /\.(tgz|tar\.gz)$/i.test(name)
    const remote = tgz ? path.posix.join(pkgOn(sid, w, from.id), `back-${rid}.tgz`) : path.posix.join(pkg, name)
    try {
      const prep = await execOnEnv(sv, tgz ? `test -d ${q(pkg)} && tar czf ${q(remote)} -C ${q(pkg)} .` : `test -f ${q(remote)}`, {}, 10 * 60_000)
      if (prep.code !== 0) { errs.push(`${sv.name}：包不在了`); continue }
      const local = path.join(dst, name)
      if (sv.id === 'local') fs.copyFileSync(remote, local)
      else {
        const key = crypto.randomBytes(16).toString('hex')
        build.expectBlob(key, sv.id, local)
        const t = await agents.blobTask(sv.id, { t: 'push', key, path: remote }).finally(() => build.pendingBlobs.delete(key))
        if (t.code !== 0) { errs.push(`${sv.name}：${t.out.slice(-150)}`); continue }
      }
      if (fs.existsSync(local)) return dst
      errs.push(`${sv.name}：没拿到`)
    } finally { if (tgz) await execOnEnv(sv, `rm -f ${q(remote)}`, {}, 60_000).catch(() => {}) }
  }
  throw new Error(`${from.targetName} ${from.version} 的包拿不回来（${errs.join('；') || '那边的服务器不在了'}）：从分支重新发`)
}

/** 存进安装包的环境：在 Opero 这台签名（apk / aab），放进项目安装包那一格（旧的删掉），发布就算成功 */
async function toPackage(r: Release, w: Workspace, d: Deploy, dir: string, pkgName: string) {
  const pk = d.package!
  let name = pkgName
  if (d.sign) {
    step(r, w, 'sign', 'running')
    const local = get<Server>('servers', 'local')
    if (!local) { step(r, w, 'sign', 'failed', '找不到 Opero 这台'); throw new Error('签名要在 Opero 这台做，但服务器列表里没有它') }
    const s = await signDir(local, dir, d.sign)
    if (!s.ok) { step(r, w, 'sign', 'failed', s.msg); throw new Error(`签名失败：${s.msg}`) }
    step(r, w, 'sign', 'done', s.msg)
    name = name.replace(/-unsigned(?=\.[^.]+$)/, '')
  }
  step(r, w, 'store', 'running')
  try {
    const x = packages.store(w, pk.platform, pk.channel, path.join(dir, pkgName), { name, version: r.version, commit: r.sha, signed: d.sign ? true : undefined, by: `发布 · ${d.name}`, note: r.note })
    step(r, w, 'store', 'done', `${packages.pub(x).slot} · ${x.file}`)
  } catch (e) { step(r, w, 'store', 'failed', (e as Error).message); throw e }
  fs.rmSync(dir, { recursive: true, force: true })
  r.kept = false
  finish(r, w, d, true)
}

/** 把包发到那台：本机直接拷，别的经 Agent 从 Opero 拿（带 sha256）；放进 <工作根>/releases/<项目>/<发布>/，tgz 解到 pkg/ */
async function sendTo(sv: Server, w: Workspace, rid: string, file: string, name: string, sha256: string): Promise<{ ok: boolean; msg: string }> {
  const dir = pkgOn(sv.id, w, rid)
  const dst = path.posix.join(dir, name)
  if (sv.id === 'local') {
    fs.mkdirSync(path.join(dir, 'pkg'), { recursive: true })
    fs.copyFileSync(file, dst)
  } else {
    const key = crypto.randomBytes(16).toString('hex')
    pulls.set(key, { to: sv.id, file, exp: Date.now() + 2 * 3600_000 })
    try {
      const t = await agents.blobTask(sv.id, { t: 'pull', key, path: dst, sha256 })
      if (t.code !== 0) return { ok: false, msg: t.out.slice(-200) || '传不过去（Agent 要升级到 0.9 以上）' }
    } finally { pulls.delete(key) }
  }
  const x = await execOnEnv(sv, /\.(tgz|tar\.gz)$/i.test(name)
    ? `mkdir -p ${q(dir + '/pkg')} && tar xzf ${q(dst)} -C ${q(dir + '/pkg')} --no-same-owner && rm -f ${q(dst)}`
    : `mkdir -p ${q(dir + '/pkg')} && mv ${q(dst)} ${q(dir + '/pkg/')}`, {}, 10 * 60_000)
  return x.code === 0 ? { ok: true, msg: '' } : { ok: false, msg: `解开失败：${x.out.slice(-200)}` }
}

/** 这个目标发的是编译出来的包（不是只跑部署命令） */
function hasPkg(w: Workspace, d: Deploy): boolean {
  try { return !!build.buildForDeploy(w, d) } catch { return false }
}

/** 在一台上部署：包里有部署脚本就跑它；没有就跑部署命令；都没有就把包里的东西复制进部署目录 */
async function deployOn(sv: Server, w: Workspace, d: Deploy, r: Release, pkgRid: string): Promise<{ ok: boolean; code: number; out: string }> {
  const pkg = path.posix.join(pkgOn(sv.id, w, pkgRid), 'pkg')
  const scriptName = (d.script || 'deploy.sh').replace(/[^\w./-]/g, '')
  const env: Record<string, string> = {
    OPERO_REF: r.sha, OPERO_VERSION: r.version, OPERO_RELEASE: r.id, KL_DEPLOY: r.id, ...(r.branch ? { OPERO_BRANCH: r.branch } : {}),
    ...(d.dir ? { OPERO_DIR: d.dir, KL_DIR: d.dir } : {}),
    ...(hasPkg(w, d) || r.rollbackOf ? { OPERO_PKG: pkg, KL_PKG: pkg } : {}),
  }
  const cmd = d.command ? fillSecrets(d.command) : undefined
  if (cmd && 'error' in cmd) return { ok: false, code: -1, out: cmd.error }
  let sh: string
  if (hasPkg(w, d) || r.rollbackOf) {
    const hasScript = (await execOnEnv(sv, `test -f ${q(pkg + '/' + scriptName)} && echo YES || true`, {}, 30_000)).out.includes('YES')
    sh = hasScript ? `cd ${q(pkg)} && bash ${q(pkg + '/' + scriptName)} ${q(pkg)} ${q(r.id)}`
      : cmd ? `${d.dir ? `mkdir -p ${q(d.dir)} && cd ${q(d.dir)} && ` : ''}${cmd.text}`
      : d.dir ? `mkdir -p ${q(d.dir)} && cp -a ${q(pkg)}/. ${q(d.dir)}/ && echo "已复制到 ${d.dir}"` : 'echo "包里没有部署脚本，也没设部署命令和部署目录" && exit 1'
  } else {
    if (!cmd) return { ok: false, code: -1, out: '没设部署命令' }
    sh = `${d.dir ? `mkdir -p ${q(d.dir)} && cd ${q(d.dir)} && ` : ''}${cmd.text}`
  }
  // 项目配置：部署前写进部署目录（.env 里 Opero 那一段），服务一起来就读得到；部署脚本要是把它删了，部署完再补一次
  const pre = await projconfig.writeOn(sv, d)
  if (pre && !pre.ok) return { ok: false, code: -1, out: pre.msg }
  const x = await execOnEnv(sv, sh, env, 60 * 60_000)
  const post = pre && x.code === 0 ? await projconfig.writeOn(sv, d) : null
  const out = (pre ? `${pre.msg}\n` : '') + (cmd && !('error' in cmd) ? scrub(x.out, cmd.secrets) : x.out) + (post && !post.ok ? `\n${post.msg}` : '')
  return { ok: x.code === 0, code: x.code, out }
}

async function health(sv: Server, url: string): Promise<{ ok: boolean; code: string }> {
  let code = ''
  for (let i = 0; i < 10; i++) {
    const h = await execOnEnv(sv, `curl -sS -o /dev/null -w '%{http_code}' --max-time 10 ${q(url)}`, {}, 20_000)
    code = h.out.trim()
    if (/^[23]\d\d$/.test(code)) return { ok: true, code }
    await new Promise((res) => setTimeout(res, 6000))
  }
  return { ok: false, code }
}

/** 部署 / 检查失败：自动退回上一个成功的版本（包还留着、环境开着自动回滚） */
async function fail(r: Release, w: Workspace, d: Deploy, why: string) {
  const prev = last(w.id, d.id, r.id)
  if (d.autoRollback !== false && prev && (prev.kept || !hasPkg(w, d)) && !r.rollbackOf) {
    step(r, w, 'rollback', 'running', `退回 ${prev.version}`)
    const outs: string[] = []
    let ok = true
    for (const sv of serversOf(d).map((id) => get<Server>('servers', id)!)) {
      const x = await deployOn(sv, w, d, { ...r, sha: prev.sha, version: prev.version, rollbackOf: prev.id }, prev.id)
      outs.push(`${sv.name}：${x.ok ? '已退回' : `退回失败（${x.code}）`}`)
      if (!x.ok) ok = false
    }
    step(r, w, 'rollback', ok ? 'done' : 'failed', outs.join('；'))
    return finish(r, w, d, false, `${why}\n${ok ? `已自动退回上一个版本 ${prev.version}` : '自动退回上一个版本也失败了，线上可能不完整，要人看'}`)
  }
  finish(r, w, d, false, why)
}

/** 这个环境上一个发成功的（不算 except 那次） */
function last(ws: string, target: string, except?: string): Release | undefined {
  return all<Release>('releases').filter((x) => x.ws === ws && x.target === target && x.status === 'success' && x.id !== except).sort((a, b) => b.started - a.started)[0]
}

function finish(r: Release, w: Workspace, d: Deploy, ok: boolean, error?: string) {
  r.status = ok ? 'success' : 'failed'
  r.ended = Date.now()
  if (!ok) r.kept = false
  if (error) r.error = error.slice(0, 2000)
  for (const s of r.steps) if (s.s === 'pending' || s.s === 'running') s.s = ok ? 'done' : 'skipped'
  save(r)
  if (r.msgId) patchMsg(r.msgId, { card: card(r, w) })
  const cur = get<Workspace>('workspaces', w.id)
  if (cur) {
    const next = { ...cur, deploys: (cur.deploys ?? []).map((x) => (x.id === d.id ? { ...x, last: new Date().toLocaleString('zh-CN'), lastOk: ok } : x)) }
    put('workspaces', next)
    emit({ t: 'put', coll: 'workspaces', item: next })
  }
  fs.rmSync(path.join(cfg.data, 'releases', r.id), { recursive: true, force: true })
  if (!ok && r.art) { fs.rmSync(artDir(r.id), { recursive: true, force: true }); r.art = false; save(r) } // 没发成功的包不给别处用
  if (ok && r.art) { try { pruneArtifacts(w, r.build) } catch { /* 清不掉下次再清 */ } }
  audit({ via: r.by, action: 'release.end', target: `${w.name} → ${d.name} ${r.version}`, level: '危险', result: ok ? '成功' : '失败', how: (error ?? '').slice(0, 80) })
  if (ok) {
    prune(w, d).catch(() => {})
    // 员工发的、它还在这一轮里（多半在等结果）：告诉它发完了，别再干等 / 重发
    if (r.emp && runner.isWorking(r.emp)) void runner.send(r.emp, `【系统自动】发布 ${w.name} → ${d.name}（${r.version}）成功了。需要的话核对一下线上，简短告诉主人结果，不用再等。`)
  } else {
    notifySafe({ type: 'release.failed', key: `release:${w.id}:${d.id}`, title: `发布失败：${w.name} → ${d.name}`, body: (error ?? '').slice(0, 120), route: r.sid ? `chat/${r.sid}` : `workspace/${w.id}`, project: w.id })
    backToEmployee(r, w, d)
  }
}

/** 员工发的、环境是「员工直接发」：把失败原因发回给它接着修；3 小时内最多 3 次，多了停下等你 */
function backToEmployee(r: Release, w: Workspace, d: Deploy) {
  if (!r.emp || !r.sid || (d.ai ?? 'ask') !== 'auto' || r.rollbackOf) return
  const emp = get<Employee>('employees', r.emp)
  if (!emp) return
  const hist = kvGet<Record<string, number[]>>('relAuto', {})
  const recent = (hist[r.sid] ?? []).filter((t) => Date.now() - t < 3 * 3600_000)
  if (recent.length >= 3) {
    system(r.sid, `发布又失败了（3 小时内已经自动让员工修了 3 次），先停下等你看：${(r.error ?? '').slice(0, 200)}`)
    return
  }
  hist[r.sid] = [...recent, Date.now()]
  kvSet('relAuto', hist)
  system(r.sid, '发布失败了，已把原因发给员工接着修')
  runner.send(emp.id, [
    `【系统自动】发布 ${w.name} → ${d.name}（${r.version}）失败了：`,
    (r.error ?? '').slice(0, 800),
    '先用 release_status 看完整的步骤和输出；是代码或编译脚本的问题就改好、提交推送，再用 release_publish 重新发；是配置问题（流水线、部署目录、签名证书、部署命令）就告诉我要改什么。',
    '同样的问题修不好、或者要我开权限的，停下来告诉我。修好了简短说一声。',
  ].join('\n\n'))
}

/** 每台只留最近 keep 个成功版本的包，旧的删掉 */
async function prune(w: Workspace, d: Deploy) {
  const keep = Math.max(1, Math.min(d.keep ?? 5, 30))
  const ok = all<Release>('releases').filter((x) => x.ws === w.id && x.target === d.id && x.status === 'success' && x.kept && !x.rollbackOf).sort((a, b) => b.started - a.started)
  for (const old of ok.slice(keep)) {
    for (const sid of serversOf(d)) {
      const sv = get<Server>('servers', sid)
      if (sv) await execOnEnv(sv, `rm -rf ${q(pkgOn(sid, w, old.id))}`, {}, 60_000).catch(() => {})
    }
    save({ ...old, kept: false })
  }
}

export const summary = (r: Release) => ({ id: r.id, target: r.targetName, version: r.version, branch: r.branch, from: r.fromLabel, sha: r.sha?.slice(0, 7), status: r.status, by: r.by, started: new Date(r.started).toLocaleString('zh-CN'), steps: r.steps.filter((s) => s.s !== 'skipped').map((s) => `${STEP_NAME[s.k]} ${MARK[s.s]}${s.msg ? ' ' + s.msg : ''}`).join(' · '), error: r.error })
