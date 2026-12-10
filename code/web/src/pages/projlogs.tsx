// 项目 → 日志：扫哪些日志、交给哪个员工、登记要盯的问题、以后不管的；扫到的问题列在下面。
// 后台 /api/workspaces/:id/logwatch（code/server/src/logwatch.ts）。都在这一块里就地改，不进别的页面。
import { useEffect, useState } from 'react'
import { ScrollText, X } from 'lucide-react'
import type { LiveIssue, LogRule, LogState, LogWatch, ProjectLog, Workspace } from '../types'
import { toast, useStore } from '../store'
import { api, call, liveEvents } from '../live'
import { Empty, Section, Tag, Toggle } from '../components/ui'
import { PathInput } from '../components/PathPicker'
import type { Nav } from './nav'

const KIND: Record<ProjectLog['kind'], string> = { file: '文件', dir: '目录', service: '系统服务', docker: 'docker 容器' }
const LV: Record<LogRule['level'], { name: string; tone: 'danger' | 'warn' | 'mute' }> = { critical: { name: '严重', tone: 'danger' }, high: { name: '错误', tone: 'warn' }, normal: { name: '一般', tone: 'mute' } }
const ST: Record<LiveIssue['status'], { name: string; tone: 'danger' | 'warn' | 'ok' | 'mute' | 'info' }> = {
  new: { name: '新的', tone: 'danger' }, fixing: { name: '员工在处理', tone: 'info' }, fixed: { name: '修好了', tone: 'ok' }, known: { name: '已知', tone: 'mute' }, ignored: { name: '忽略', tone: 'mute' }, later: { name: '以后再说', tone: 'mute' }, checking: { name: '员工在查', tone: 'info' },
}
const ago = (t?: number) => {
  if (!t) return '还没扫过'
  const m = (Date.now() - t) / 60_000
  return m < 1 ? '刚扫过' : m < 60 ? `${Math.round(m)} 分钟前扫过` : m < 1440 ? `${Math.round(m / 60)} 小时前扫过` : `${Math.round(m / 1440)} 天前扫过`
}
const SEV: Record<LiveIssue['severity'], string> = { high: '严重', mid: '错误', low: '一般' }

interface Suggest { server: string; kind: ProjectLog['kind']; path: string; env: ProjectLog['env']; from: string; why: string }
interface View { watch: LogWatch; states: Record<string, LogState | null>; issues: LiveIssue[]; suggest?: Suggest[]; modes?: Record<string, 'agent' | 'local' | 'poll'> }
/** 谁在读：Agent / Opero 实时（2 秒），只用 SSH 的每分钟 */
const MODE: Record<string, { name: string; tip: string }> = {
  agent: { name: '实时', tip: '这台的 Agent 在读，2 秒内发现' },
  local: { name: '实时', tip: 'Opero 这台自己在读，2 秒内发现' },
  poll: { name: '每分钟', tip: '这台只用 SSH 接入（或 Agent 还没升级）：每分钟去读一次；装上 Agent 就是实时的' },
}

export function ProjectLogsSection({ w, nav }: { w: Workspace; nav: Nav }) {
  const emps = useStore((s) => s.employees)
  const servers = useStore((s) => s.servers)
  const [v, setV] = useState<View | null>(null)
  const [adding, setAdding] = useState(false)
  const [ruleOpen, setRuleOpen] = useState(false)
  const [ign, setIgn] = useState('')
  const [scanning, setScanning] = useState(false)
  useEffect(() => {
    const load = () => { api<View>('GET', `/api/workspaces/${w.id}/logwatch`).then(setV).catch(() => {}) }
    load()
    const on = (e: Event) => { if ((e as CustomEvent).detail?.ws === w.id) load() }
    liveEvents.addEventListener('logwatch', on)
    return () => liveEvents.removeEventListener('logwatch', on)
  }, [w.id])
  if (!v) return null
  const lw = v.watch
  const save = async (patch: Partial<LogWatch>, msg?: string) => {
    const r = await call<{ watch: LogWatch }>('PUT', `/api/workspaces/${w.id}/logwatch`, patch, msg)
    if (r) setV((cur) => (cur ? { ...cur, watch: r.watch } : cur))
    return !!r
  }
  const svName = (id: string) => servers.find((s) => s.id === id)?.name ?? id
  // 开 / 关：开了以后按每条日志实际谁在读来说（装了 Agent 的是那台的 Agent 实时读，只用 SSH 的才每分钟读一次）
  const turn = async (on: boolean) => {
    if (!(await save({ on }, on ? undefined : '不扫了'))) return
    if (!on) return
    const nv = await api<View>('GET', `/api/workspaces/${w.id}/logwatch`).catch(() => null)
    if (nv) setV(nv)
    const slow = [...new Set((nv?.watch.logs ?? []).filter((l) => nv?.modes?.[l.id] === 'poll').map((l) => svName(l.server)))]
    toast(slow.length ? `开始扫了：${slow.join('、')} 只用 SSH 接入（或 Agent 要升级），每分钟读一次；别的服务器由 Agent 实时读` : '开始扫了：由服务器上的 Agent 实时读新增的日志，2 秒内发现')
  }
  // 负责的员工：这个项目的员工排前面
  const mine = emps.filter((e) => e.workspace === w.id)
  const others = emps.filter((e) => e.workspace !== w.id)
  const scan = async () => { setScanning(true); const r = await call<{ scanned: number; handed: number; live: number }>('POST', `/api/workspaces/${w.id}/logwatch/scan`, undefined, '扫过了'); setScanning(false); if (r) api<View>('GET', `/api/workspaces/${w.id}/logwatch`).then(setV).catch(() => {}) }
  const open = v.issues.filter((i) => i.status === 'new' || i.status === 'checking' || i.status === 'fixing')
  return (
    <Section title="日志" right={<span className="pl-head">{lw.logs.length > 0 && <button className="btn ghost sm" disabled={scanning} onClick={scan}>{scanning ? '在扫…' : '现在扫一次'}</button>}<span className={'pl-onoff' + (lw.on ? ' on' : '')}>{lw.on ? '自动扫描开着' : '自动扫描关着'}</span><Toggle label="自动扫描" on={lw.on} onChange={turn} /></span>}>
      {/* 登记了日志但没开：一眼看得出（以前只有一个没字的开关，看不出是关着的） */}
      {!lw.on && lw.logs.length > 0 && <div className="pl-off">自动扫描关着：下面的日志现在不会扫，出了错也不会进待处理。点右上角的开关打开，或者跟员工说「打开日志扫描」</div>}
      {/* 交给谁 */}
      <div className="lrow">
        <span className="row-main"><span className="row-title">扫到的问题交给</span><span className="row-sub">它查原因、修，修好标「已修好」；新的严重问题、修好又出现才提醒你</span></span>
        <select className="ctl-select" value={lw.employee ?? ''} onChange={(e) => save({ employee: e.target.value || undefined })}>
          <option value="">选一个员工</option>
          {mine.length > 0 && <optgroup label="这个项目的">{mine.map((e) => <option key={e.id} value={e.id}>{e.name}{e.role ? ` · ${e.role}` : ''}</option>)}</optgroup>}
          {others.length > 0 && <optgroup label="其他员工">{others.map((e) => <option key={e.id} value={e.id}>{e.name}{e.role ? ` · ${e.role}` : ''}</option>)}</optgroup>}
        </select>
      </div>

      {/* 扫哪些 */}
      {lw.logs.map((l) => {
        const st = v.states[l.id]
        return (
          <div key={l.id} className="lrow pl-log">
            <ScrollText size={17} className="pl-ico" />
            <span className="row-main">
              <span className="row-title"><span data-no-i18n="">{svName(l.server)}</span>{' · '}<span className="mono" data-no-i18n="">{l.path}</span>{lw.on && v.modes?.[l.id] && <span className={'pl-mode' + (v.modes[l.id] === 'poll' ? ' slow' : '')} title={MODE[v.modes[l.id]].tip}>{MODE[v.modes[l.id]].name}</span>}</span>
              <span className="row-sub">
                {KIND[l.kind]}{l.env === '测试' ? ' · 测试环境（只记不交）' : ''}{' · '}
                {st?.error ? <span className="pl-err" data-no-i18n="">{st.error}</span> : <>{ago(st?.scanned ?? undefined)}{st?.hits ? ` · 扫到 ${st.hits} 次` : ''}{st?.note ? ` · ${st.note}` : ''}</>}
              </span>
            </span>
            <button className="btn ghost sm icon" title="不扫这个了" onClick={() => { if (confirm(`不再扫 ${svName(l.server)} 的 ${l.path}？`)) void save({ logs: lw.logs.filter((x) => x.id !== l.id) }, '已去掉') }}><X size={15} /></button>
          </div>
        )
      })}
      {(v.suggest ?? []).length > 0 && (
        <div className="pad"><div className="pl-tip">
          <div className="pl-tip-head">
            <span>{lw.logs.length ? '发布目标里还有这些日志没加' : '这个项目是经 Opero 发布的，日志多半在这些地方'}</span>
            {v.suggest!.length > 1 && <button className="btn ghost sm" onClick={async () => { if (await save({ logs: [...lw.logs, ...v.suggest!.map((x) => ({ id: '', server: x.server, kind: x.kind, path: x.path, env: x.env }))] }, '已加上')) api<View>('GET', `/api/workspaces/${w.id}/logwatch`).then(setV).catch(() => {}) }}>全部加上</button>}
          </div>
          {v.suggest!.map((x) => (
            <div key={x.server + x.kind + x.path} className="pl-tip-row">
              <span className="row-main">
                <span><span data-no-i18n="">{svName(x.server)}</span>{' · '}{x.kind === 'service' ? '服务 ' : ''}<span className="mono" data-no-i18n="">{x.path}</span></span>
                <small>{x.why === '部署目录' ? '部署目录（扫里面和下一层的 *.log）' : x.why === '发布后重启的服务' ? '发布后重启的服务（systemd 日志）' : x.why}{' · '}<span>{`发布目标「${x.from}」`}</span>{' · '}{x.env === '测试' ? '测试（只记不交）' : '生产'}</small>
              </span>
              <button className="btn default sm" onClick={async () => { if (await save({ logs: [...lw.logs, { id: '', server: x.server, kind: x.kind, path: x.path, env: x.env }] }, '已加上')) api<View>('GET', `/api/workspaces/${w.id}/logwatch`).then(setV).catch(() => {}) }}>加上</button>
            </div>
          ))}
          <small className="sub">{'也可以直接跟员工说「监听我们的日志」，它会自己加上、打开扫描'}</small>
        </div></div>
      )}
      {lw.logs.length === 0 && !adding && !(v.suggest ?? []).length && <Empty>还没加日志：加上要扫的日志、选一个负责的员工，扫到问题就交给它</Empty>}
      {adding ? <AddLog servers={servers} onCancel={() => setAdding(false)} onAdd={async (l) => { if (await save({ logs: [...lw.logs, l] }, '已加上：下一轮开始扫（从现在的位置往后读）')) setAdding(false) }} />
        : <div className="pad pl-add"><button className="btn default sm" onClick={() => setAdding(true)}>+ 加日志</button></div>}

      {/* 要盯的问题 */}
      <div className="lrow col pl-rules">
        <div className="pl-rules-head"><b>算问题的</b><button className="btn ghost sm" onClick={() => setRuleOpen(!ruleOpen)}>{ruleOpen ? '收起' : '+ 登记一个'}</button></div>
        <div className="pl-rule">
          <span className="row-main"><span>ERROR / FATAL 级别的行</span><small>按行首级别、JSON 的 level 认；FATAL 算严重，ERROR 算错误</small></span>
          <Toggle on={lw.levelRule} onChange={(on) => save({ levelRule: on })} />
        </div>
        {lw.rules.map((r) => (
          <div key={r.id} className="pl-rule">
            <span className="row-main"><span><span data-no-i18n="">{r.name}</span> <Tag tone={LV[r.level].tone}>{LV[r.level].name}</Tag></span><small><span className="mono" data-no-i18n="">{r.match}</span>{r.exclude ? <>{' · 除了有：'}<span data-no-i18n="">{r.exclude}</span></> : null}</small></span>
            <Toggle on={r.on} onChange={(on) => save({ rules: lw.rules.map((x) => (x.id === r.id ? { ...x, on } : x)) })} />
            <button className="btn ghost sm icon" title="去掉" onClick={() => save({ rules: lw.rules.filter((x) => x.id !== r.id) })}><X size={15} /></button>
          </div>
        ))}
        {ruleOpen && <AddRule onAdd={async (r) => { if (await save({ rules: [...lw.rules, r] }, '已登记')) setRuleOpen(false) }} />}
        <div className="pl-ign">
          <span className="sub">不算问题的（有这些字的行）：</span>
          {lw.ignores.map((x) => <span key={x} className="chip pl-chip"><span data-no-i18n="">{x}</span><button type="button" title="去掉" onClick={() => save({ ignores: lw.ignores.filter((y) => y !== x) })}><X size={12} /></button></span>)}
          <input className="pl-ign-input" value={ign} onChange={(e) => setIgn(e.target.value)} placeholder="比如 Broken pipe，回车加上"
            onKeyDown={async (e) => { if (e.key === 'Enter' && ign.trim()) { if (await save({ ignores: [...lw.ignores, ign.trim()] })) setIgn('') } }} />
        </div>
      </div>

      {/* 扫到的 */}
      {v.issues.length > 0 && (
        <div className="lrow col pl-issues">
          <div className="pl-rules-head"><b>{open.length ? `扫到的问题 · ${open.length} 个没处理完` : '扫到的问题'}</b><button className="btn ghost sm" onClick={() => nav.push({ page: 'issues' })}>问题清单</button></div>
          {v.issues.slice(0, 8).map((i) => (
            <div key={i.id} role="button" tabIndex={0} className="pl-issue" onClick={() => nav.push({ page: 'issue', params: { id: i.id } })} onKeyDown={(e) => e.key === 'Enter' && nav.push({ page: 'issue', params: { id: i.id } })}>
              <span className="row-main"><span data-no-i18n="">{i.title}</span><small>{`${SEV[i.severity]} · ${i.count} 次 · 最近 ${new Date(i.last).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`}</small></span>
              <Tag tone={ST[i.status].tone}>{ST[i.status].name}</Tag>
              <button type="button" className="btn ghost sm" title="有这一行的以后不算问题" onClick={(e) => { e.stopPropagation(); if (confirm(`以后不管「${i.title.slice(0, 60)}」？同样的错误（编号、时间不同也算）以后都不算问题`)) void save({ ignoreIssue: i.id } as Partial<LogWatch>, '以后不管它了').then(() => api<View>('GET', `/api/workspaces/${w.id}/logwatch`).then(setV)) }}>不管</button>
            </div>
          ))}
        </div>
      )}
    </Section>
  )
}

function AddLog({ servers, onAdd, onCancel }: { servers: { id: string; name: string; logSrc?: { kind: string; path: string }[] }[]; onAdd: (l: ProjectLog) => void; onCancel: () => void }) {
  const [server, setServer] = useState(servers.find((s) => s.id === 'local')?.id ?? servers[0]?.id ?? '')
  const [kind, setKind] = useState<ProjectLog['kind']>('file')
  const [path, setPath] = useState('')
  const [env, setEnv] = useState<ProjectLog['env']>('生产')
  const [svcs, setSvcs] = useState<string[] | null>(null)
  const sv = servers.find((s) => s.id === server)
  useEffect(() => {
    setSvcs(null)
    if (kind === 'service' && server) api<{ services: string[] }>('GET', `/api/servers/${server}/services`).then((r) => setSvcs(r.services)).catch(() => setSvcs([]))
  }, [kind, server])
  const known = (sv?.logSrc ?? []).filter((x) => x.kind === 'file' || x.kind === 'dir' || x.kind === 'service')
  return (
    <div className="pad pl-form">
      <div className="pl-form-row">
        <select className="ctl-select" value={server} onChange={(e) => { setServer(e.target.value); setPath('') }} aria-label="服务器">
          {servers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <div className="seg">{(Object.keys(KIND) as ProjectLog['kind'][]).map((k) => <button key={k} type="button" className={kind === k ? 'on' : ''} onClick={() => { setKind(k); setPath('') }}>{KIND[k]}</button>)}</div>
      </div>
      {known.length > 0 && (
        <div className="chips"><span className="sub">这台登记过的：</span>{known.map((x) => <button key={x.kind + x.path} type="button" className={'chip' + (path === x.path ? ' on' : '')} onClick={() => { setKind(x.kind as ProjectLog['kind']); setPath(x.path) }}><span className="mono" data-no-i18n="">{x.path}</span></button>)}</div>
      )}
      {kind === 'file' && <PathInput server={server} value={path} onChange={setPath} files dirs={false} placeholder="/var/log/shop/app.log（可以带 *）" />}
      {kind === 'dir' && <PathInput server={server} value={path} onChange={setPath} placeholder="/var/log/shop（扫里面的 *.log）" />}
      {kind === 'service' && (svcs === null ? <span className="sub">在读这台的服务…</span>
        : <select className="ctl-select" value={path} onChange={(e) => setPath(e.target.value)}><option value="">选一个正在跑的服务</option>{svcs.map((x) => <option key={x} value={x}>{x}</option>)}</select>)}
      {kind === 'docker' && <input className="mono" value={path} onChange={(e) => setPath(e.target.value.trim())} placeholder="容器名，比如 shop-api" />}
      <div className="pl-form-row">
        <div className="seg">{(['生产', '测试'] as const).map((x) => <button key={x} type="button" className={env === x ? 'on' : ''} onClick={() => setEnv(x)}>{x === '生产' ? '生产' : '测试（只记不交）'}</button>)}</div>
        <span className="pl-grow" />
        <button className="btn ghost sm" onClick={onCancel}>取消</button>
        <button className="btn primary sm" disabled={!server || !path.trim()} onClick={() => onAdd({ id: '', server, kind, path: path.trim(), env })}>加上</button>
      </div>
    </div>
  )
}

function AddRule({ onAdd }: { onAdd: (r: LogRule) => void }) {
  const [match, setMatch] = useState('')
  const [level, setLevel] = useState<LogRule['level']>('high')
  const [name, setName] = useState('')
  const [exclude, setExclude] = useState('')
  return (
    <div className="pl-form">
      <input className="mono" value={match} onChange={(e) => setMatch(e.target.value)} placeholder="日志里有这些字就算，比如 支付回调失败；正则写成 /timeout \d+ms/" autoFocus />
      <div className="pl-form-row">
        <div className="seg">{(Object.keys(LV) as LogRule['level'][]).map((k) => <button key={k} type="button" className={level === k ? 'on' : ''} onClick={() => setLevel(k)}>{LV[k].name}</button>)}</div>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="叫什么（可不填）" className="pl-grow" />
      </div>
      <input value={exclude} onChange={(e) => setExclude(e.target.value)} placeholder="除了有这些字的（可不填，逗号隔开）" />
      <div className="pl-form-row"><span className="pl-grow" /><button className="btn primary sm" disabled={!match.trim()} onClick={() => onAdd({ id: '', name: name.trim() || match.trim(), match: match.trim(), level, exclude: exclude.trim() || undefined, on: true })}>登记</button></div>
    </div>
  )
}
