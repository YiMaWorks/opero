// 项目的「待处理」：员工记下来（issue_report：线上问题、代码问题、优化建议、要你定的、没做完的），你来处理。
// 会话右下角项目旁边的「待处理」打开（params.ws = 这个项目）；「项目」页签里的「待处理」看所有项目（没有 ws）。
// 每条：点开看说明 → 交给员工（可以补一句）/ 以后再说（7 / 30 天后回来）/ 不用修（同样的不再进来）/ 已处理；勾好几条一起处理，
// 交给员工的合成一条消息发过去。后台 code/server/src/issues.ts，接口 /api/issues/:id/action、/api/issues/batch。
import { useState } from 'react'
import type { LiveIssue } from '../types'
import { useStore } from '../store'
import { call } from '../live'
import { Empty, PageHeader, Segmented, Tag } from '../components/ui'
import { Markdown } from '../components/Markdown'
import { headNav, type PageProps } from './nav'

type Kind = NonNullable<LiveIssue['kind']>
export const KIND: Record<Kind, { label: string; tone: 'danger' | 'warn' | 'info' | 'primary' | 'mute' }> = {
  prod: { label: '线上问题', tone: 'danger' }, bug: { label: '代码问题', tone: 'warn' }, idea: { label: '优化建议', tone: 'info' }, decide: { label: '要你定', tone: 'primary' }, todo: { label: '没做完', tone: 'mute' },
}
const SEV: Record<LiveIssue['severity'], string> = { high: '高', mid: '中', low: '低' }
const SEV_RANK: Record<LiveIssue['severity'], number> = { high: 0, mid: 1, low: 2 }
type Tab = 'new' | 'fixing' | 'later' | 'done'
const tabOf = (i: LiveIssue): Tab => (i.status === 'new' ? 'new' : i.status === 'fixing' || i.status === 'checking' ? 'fixing' : i.status === 'later' ? 'later' : 'done')
const PROD = /生产|正式|線上|线上|prod|production|live/i
const ago = (ts: number) => { const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前` }
const day = (ts?: number) => (ts ? new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '')

/** 还没处理的条数（会话右下角按钮上的数字）：只算「待处理」，在修 / 以后再说的不算 */
export const openCount = (issues: LiveIssue[], ws?: string) => issues.filter((i) => i.status === 'new' && (!ws || i.workspace === ws)).length

export function TodosPage({ params, nav }: PageProps) {
  const all = useStore((s) => s.liveIssues)
  const emps = useStore((s) => s.employees)
  const wss = useStore((s) => s.workspaces)
  const servers = useStore((s) => s.servers)
  // 哪个环境（生产 / 测试…）：日志扫到的看那条日志登记的环境，不然看服务器的环境标签
  const envOf = (i: LiveIssue) => wss.find((w) => w.id === i.workspace)?.logWatch?.logs.find((l) => l.id === i.log)?.env ?? servers.find((s) => s.id === i.server)?.env ?? ''
  const svName = (i: LiveIssue) => servers.find((s) => s.id === i.server)?.name ?? ''
  const ws = params.ws ? wss.find((w) => w.id === params.ws) : undefined
  const mine = all.filter((i) => !params.ws || i.workspace === params.ws)
  const [tab, setTab] = useState<Tab>('new')
  const [kind, setKind] = useState<Kind | ''>('')
  const [open, setOpen] = useState('')
  const [sel, setSel] = useState<string[]>([])
  const [fixer, setFixer] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const n = (t: Tab) => mine.filter((i) => tabOf(i) === t).length
  const inTab = mine.filter((i) => tabOf(i) === tab)
  const kinds = (Object.keys(KIND) as Kind[]).filter((k) => inTab.some((i) => (i.kind ?? 'prod') === k))
  const list = inTab.filter((i) => !kind || (i.kind ?? 'prod') === kind)
    .sort((a, b) => (tab === 'done' ? b.last - a.last : SEV_RANK[a.severity] - SEV_RANK[b.severity] || b.last - a.last))
  const who = (id?: string) => (id === 'logwatch' ? '日志扫描' : id === 'web' ? '网页' : emps.find((e) => e.id === id)?.name ?? '')
  const projEmps = emps.filter((e) => !params.ws || e.workspace === params.ws)
  const canPick = tab === 'new' || tab === 'later'

  const act = async (ids: string[], action: string, extra: Record<string, unknown> = {}, msg?: string) => {
    setBusy(true)
    const r = ids.length === 1
      ? await call('POST', `/api/issues/${ids[0]}/action`, { action, ...extra }, msg)
      : await call<{ done: number; sent: string[] }>('POST', '/api/issues/batch', { ids, action, ...extra }, msg)
    setBusy(false)
    if (r) { setSel((s) => s.filter((x) => !ids.includes(x))); setOpen(''); setNote('') }
  }
  const give = (ids: string[]) => act(ids, 'fix', { fixer: fixer || undefined, note: note.trim() || undefined }, ids.length > 1 ? `已交给员工修：${ids.length} 条合成一条消息发过去了` : '已交给员工修')
  // 先查：只查原因、给建议，不改代码不动服务器；查完回到「待处理」等你定
  const check = (ids: string[]) => act(ids, 'check', { fixer: fixer || undefined, note: note.trim() || undefined }, ids.length > 1 ? `已交给员工先查：${ids.length} 条，只查不改` : '已交给员工先查：只查不改，查完回到待处理')
  const later = (ids: string[], days: number) => act(ids, 'later', { days }, `放到以后再说：${days} 天后回到待处理`)
  const drop = (ids: string[]) => {
    const why = prompt(`${ids.length > 1 ? `这 ${ids.length} 条` : '这条'}不用修？写一句原因（可以不写）。以后员工再记同样的问题，不会再进来`)
    if (why === null) return
    void act(ids, 'drop', { note: why.trim() || undefined }, '已标成不用修')
  }

  // 交给谁 + 补一句：展开的那条和勾选的几条共用
  const giveBox = (ids: string[]) => (
    <div className="todo-give">
      <select className="ctl-select" value={fixer} onChange={(e) => setFixer(e.target.value)} title="交给谁">
        <option value="">交给项目的员工</option>
        {projEmps.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
      </select>
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="补一句（可以不写）：比如「先修高的」「按方案 B」" />
      <button className="btn default sm" disabled={busy} onClick={() => check(ids)} title="只查原因、影响和建议，不改代码、不动服务器和数据；查完回到待处理，改不改你定">{ids.length > 1 ? `先查（${ids.length} 条）` : '先查（不改）'}</button>
      <button className="btn primary sm" disabled={busy} onClick={() => give(ids)}>{ids.length > 1 ? `交给员工修（${ids.length} 条）` : '交给员工修'}</button>
    </div>
  )

  return (
    <div className="page">
      <PageHeader title="待处理" sub={ws ? ws.name : '所有项目'} {...headNav(nav)} />
      <div className="page-body">
        <p className="todo-hint">员工发现了但没马上做的事都记在这里：线上问题、代码问题、优化建议、要你定的、没做完的。也可以直接跟员工说「把待处理里高的都修了」「第二条不用修」。</p>
        <div className="pad todo-tabs">
          <Segmented value={tab} onChange={(v) => { setTab(v); setSel([]); setOpen(''); setKind('') }} options={[
            { value: 'new', label: `待处理 · ${n('new')}` }, { value: 'fixing', label: `在处理 · ${n('fixing')}` }, { value: 'later', label: `以后再说 · ${n('later')}` }, { value: 'done', label: '处理过的' },
          ]} />
          {kinds.length > 1 && (
            <div className="chips">
              <button className={'chip' + (!kind ? ' on' : '')} onClick={() => setKind('')}>全部</button>
              {kinds.map((k) => <button key={k} className={'chip' + (kind === k ? ' on' : '')} onClick={() => setKind(k)}>{KIND[k].label}</button>)}
            </div>
          )}
        </div>
        {/* 批量：全选（当前这一页筛出来的）→ 一起先查 / 修 / 以后再说 / 不用修 / 已处理 */}
        {canPick && list.length > 1 && (
          <label className="todo-all">
            <input type="checkbox" checked={list.every((i) => sel.includes(i.id))} ref={(el) => { if (el) el.indeterminate = sel.length > 0 && !list.every((i) => sel.includes(i.id)) }}
              onChange={(e) => setSel(e.target.checked ? list.map((i) => i.id) : [])} />
            <span>{sel.length ? `已选 ${sel.length} 条` : `全选（${list.length} 条${kind ? `「${KIND[kind].label}」` : ''}）`}</span>
          </label>
        )}
        {sel.length > 0 && (
          <div className="todo-batch">
            <b>{`已选 ${sel.length} 条，一起：`}</b>
            {giveBox(sel)}
            <div className="row-actions">
              <button className="btn ghost sm" disabled={busy} onClick={() => later(sel, 7)}>7 天后再说</button>
              <button className="btn ghost sm" disabled={busy} onClick={() => drop(sel)}>不用修</button>
              <button className="btn ghost sm" disabled={busy} onClick={() => act(sel, 'fixed', {}, `${sel.length} 条标成已处理`)}>已经处理了</button>
              <button className="btn ghost sm" onClick={() => setSel([])}>取消选择</button>
            </div>
          </div>
        )}
        {list.length === 0 && <Empty>{tab === 'new' ? '没有待处理的' : tab === 'fixing' ? '没有在处理的' : tab === 'later' ? '没有放到以后的' : '还没有处理过的'}</Empty>}
        <div className="todo-list">
          {list.map((i) => {
            const k = i.kind ?? 'prod'
            const on = open === i.id
            const w = !params.ws ? wss.find((x) => x.id === i.workspace)?.name : ''
            return (
              <div key={i.id} className={'todo' + (on ? ' open' : '') + (sel.includes(i.id) ? ' sel' : '')}>
                <div className="todo-row" onClick={() => setOpen(on ? '' : i.id)}>
                  {canPick && <input type="checkbox" checked={sel.includes(i.id)} onClick={(e) => e.stopPropagation()} onChange={(e) => setSel((s) => (e.target.checked ? [...s, i.id] : s.filter((x) => x !== i.id)))} aria-label="选中" />}
                  <i className={`todo-sev s-${i.severity}`} title={`轻重：${SEV[i.severity]}`} />
                  <span className="todo-main">
                    <span className="todo-title">{envOf(i) && <Tag tone={PROD.test(envOf(i)) ? 'danger' : 'mute'}>{envOf(i)}</Tag>}<Tag tone={KIND[k].tone}>{KIND[k].label}</Tag>{i.note?.startsWith('查过了') && i.status === 'new' && <Tag tone="ok">查过了</Tag>}<span data-no-i18n="">{i.title}</span></span>
                    <small>{[w, svName(i), who(i.reporter) && `${who(i.reporter)} 记的`, ago(i.first), i.count > 1 && `${i.count} 次`, i.status === 'fixing' && who(i.fixer) && `${who(i.fixer)} 在修`, i.status === 'checking' && who(i.fixer) && `${who(i.fixer)} 在查（不改）`, i.status === 'later' && `${day(i.ignoreUntil)} 回来`, tab === 'done' && (i.status === 'fixed' ? '已处理' : i.status === 'known' ? '已知' : i.ignoreUntil ? '暂时忽略' : '不用修')].filter(Boolean).join(' · ')}</small>
                  </span>
                </div>
                {on && (
                  <div className="todo-body">
                    {i.detail && <div className="todo-detail"><Markdown text={i.detail} /></div>}
                    {i.cause && <p className="sub"><b>{i.note?.startsWith('查过了') ? '查到的原因：' : '可能原因：'}</b><span data-no-i18n="">{i.cause}</span></p>}
                    {i.sample && <pre className="console" data-no-i18n="">{i.sample.slice(0, 3000)}</pre>}
                    {i.note && <p className="todo-note" data-no-i18n="">{i.note}</p>}
                    {!i.detail && !i.sample && !i.cause && <p className="sub">没写说明</p>}
                    {canPick && (
                      <>
                        {giveBox([i.id])}
                        <div className="row-actions">
                          <button className="btn ghost sm" disabled={busy} onClick={() => later([i.id], 7)}>7 天后再说</button>
                          <button className="btn ghost sm" disabled={busy} onClick={() => later([i.id], 30)}>30 天后再说</button>
                          <button className="btn ghost sm" disabled={busy} onClick={() => drop([i.id])}>不用修</button>
                          <button className="btn ghost sm" disabled={busy} onClick={() => act([i.id], 'fixed', {}, '标成已处理')}>已经处理了</button>
                        </div>
                      </>
                    )}
                    {tab === 'fixing' && (
                      <div className="row-actions">
                        <button className="btn ghost sm" disabled={busy} onClick={() => act([i.id], 'fixed', {}, '标成已处理')}>已经处理了</button>
                        <button className="btn ghost sm" disabled={busy} onClick={() => act([i.id], 'reopen', {}, '放回待处理')}>放回待处理</button>
                      </div>
                    )}
                    {tab === 'done' && <div className="row-actions"><button className="btn ghost sm" disabled={busy} onClick={() => act([i.id], 'reopen', {}, '重新打开了')}>重新打开</button></div>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {tab !== 'done' && list.length > 0 && canPick && <p className="todo-foot">{'点一条看说明；勾好几条可以一起交给员工（合成一条消息）'}</p>}
      </div>
    </div>
  )
}

/** 会话右下角项目旁边的按钮：有待处理显示条数 */
export function TodoButton({ ws, onOpen, chip }: { ws: string; onOpen: () => void; chip?: boolean }) {
  const n = useStore((s) => openCount(s.liveIssues, ws))
  return (
    <button type="button" className={(chip ? 'm-menu-chip' : '') + ' todo-btn' + (n ? ' has' : '')} onClick={onOpen} title={n ? `${n} 条待处理：员工记下来、等你处理的` : '待处理：员工记下来、等你处理的事'}>
      待处理{n > 0 && <em>{n}</em>}
    </button>
  )
}

