// 聊天信息 →「权限」：给这个员工开 / 关权限，一处搞定（核心是给权限方便）。
//   ① 它在等你同意的申请（同意 / 不给，和聊天里的卡片同一个动作）
//   ② 凭证：一行一个开关，点了马上生效；能搜、按分类筛；「以后新加的这一类也给它」；只有你本人能用的也能直接开（要验证本人）
//   ③ 能改解析的域名：一行一个开关
// 后台：POST /api/employees/:id/perm（有在等的申请会一起标完成、告诉员工）
import { useMemo, useState } from 'react'
import { KeyRound, Globe, ShieldCheck } from 'lucide-react'
import type { Credential, Employee, Message } from '../types'
import { useStore } from '../store'
import { call } from '../live'
import { typeLabel } from '../credmeta'
import { headNav, type PageProps } from '../pages/nav'
import { Empty, PageHeader, Tag, Toggle } from './ui'

export function EmpPermsPage({ params, nav }: PageProps) {
  const emp = useStore((s) => s.employees.find((x) => x.id === params.id))
  const creds = useStore((s) => s.credentials)
  const domains = useStore((s) => s.domains)
  const sid = useStore((s) => s.sessions.find((x) => x.employee === params.id)?.id)
  const msgs = useStore((s) => (sid ? s.messages[sid] : undefined))
  const [q, setQ] = useState('')
  const [g, setG] = useState('全部')
  const [busy, setBusy] = useState('')
  if (!emp) return <div className="page"><PageHeader title="权限" {...headNav(nav)} /><Empty>这个员工不在了</Empty></div>
  const pending = (msgs ?? []).filter((m) => m.kind === 'card' && m.card?.data?.perm && m.card.state === 'open')
  const mine = new Set(emp.creds ?? [])
  const myDns = new Set(emp.dns ?? [])
  const groups = ['全部', ...[...new Set(creds.map((c) => c.group as string))]]
  const shown = creds.filter((c) => (g === '全部' || c.group === g) && (!q || `${c.name} ${c.kind} ${c.group} ${c.user ?? ''}`.toLowerCase().includes(q.toLowerCase())))
  // 给了的排前面，同一类挨着
  const sorted = [...shown].sort((a, b) => Number(mine.has(b.id)) - Number(mine.has(a.id)) || a.group.localeCompare(b.group))
  const flip = async (kind: 'credential' | 'domain', id: string, on: boolean, msg: string) => {
    setBusy(id)
    await call('POST', `/api/employees/${emp.id}/perm`, { kind, id, on }, msg)
    setBusy('')
  }
  const answer = async (m: Message, action: 'allow' | 'deny') => {
    setBusy(m.id)
    await call('POST', `/api/messages/${m.id}/action`, { action }, action === 'allow' ? '已给，它已经知道了' : '没给，它已经知道了')
    setBusy('')
  }
  const auto = (emp.credGroups ?? []).includes(g)
  const setAuto = (on: boolean) => call('PUT', `/api/employees/${emp.id}`, { ...emp, credGroups: on ? [...new Set([...(emp.credGroups ?? []), g])] : (emp.credGroups ?? []).filter((x) => x !== g) } satisfies Employee, on ? `以后新加的「${g}」凭证会自动给它` : '已关掉')
  return (
    <div className="page">
      <PageHeader title="权限" sub={emp.name} {...headNav(nav)} />
      <div className="page-body ci perm">
        {pending.length > 0 && (
          <section className="ci-card perm-wait">
            <div className="ci-head"><b><ShieldCheck size={16} />{`在等你同意 · ${pending.length}`}</b></div>
            {pending.map((m) => {
              const rows = (m.card!.data.rows ?? []) as [string, string][]
              const what = rows.find((r) => r[0] === '要什么')?.[1] ?? String(m.card!.data.title ?? '')
              const why = rows.find((r) => r[0] === '为什么')?.[1]
              return (
                <div key={m.id} className="perm-req">
                  <span className="perm-req-main"><b data-no-i18n="">{what}</b>{why && <small data-no-i18n="">{why}</small>}</span>
                  <span className="perm-req-acts">
                    <button className="btn ghost sm" disabled={busy === m.id} onClick={() => answer(m, 'deny')}>不给</button>
                    <button className={'btn sm ' + (m.card!.level === 'danger' ? 'danger' : 'primary')} disabled={busy === m.id} onClick={() => answer(m, 'allow')}>同意</button>
                  </span>
                </div>
              )
            })}
          </section>
        )}

        <section className="ci-card">
          <div className="ci-head"><b><KeyRound size={16} />凭证</b><span>{`给了 ${creds.filter((c) => mine.has(c.id)).length} / ${creds.length}`}</span></div>
          <p className="perm-hint">打开就能用（经 Opero 用，永远看不到值）；关掉马上收回。</p>
          {creds.length > 6 && <input className="perm-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`搜 ${creds.length} 个凭证`} />}
          {groups.length > 2 && <div className="chips perm-chips">{groups.map((x) => <button key={x} type="button" className={'chip' + (g === x ? ' on' : '')} onClick={() => setG(x)}>{x}</button>)}</div>}
          {creds.length === 0 && <Empty>还没有凭证：到「应用 → 权限和凭证」加</Empty>}
          {creds.length > 0 && sorted.length === 0 && <Empty>没有符合的凭证</Empty>}
          {sorted.map((c) => <CredRow key={c.id} c={c} on={mine.has(c.id)} busy={busy === c.id}
            onChange={(on) => flip('credential', c.id, on, on ? `已给「${c.name}」` : `已收回「${c.name}」`)} />)}
          {g !== '全部' && (
            <div className="perm-row perm-auto">
              <span className="perm-main"><b>{`以后新加的「${g}」凭证也自动给它`}</b></span>
              <Toggle on={auto} onChange={setAuto} />
            </div>
          )}
        </section>

        <section className="ci-card">
          <div className="ci-head"><b><Globe size={16} />能改解析的域名</b><span>{`给了 ${domains.filter((d) => myDns.has(d.id)).length} / ${domains.length}`}</span></div>
          {domains.length === 0
            ? <p className="perm-hint">还没登记域名。要它帮你改解析，先到「应用 → 域名」登记。</p>
            : <p className="perm-hint">打开后它能改这个域名的解析（改之前照它的审核方式问你）。</p>}
          {domains.map((d) => (
            <div key={d.id} className="perm-row">
              <span className="perm-main"><b className="mono" data-no-i18n="">{d.domain}</b><small>{d.provider === 'aliyun' ? '阿里云' : 'Cloudflare'}</small></span>
              <Toggle on={myDns.has(d.id)} onChange={(on) => { if (busy !== d.id) void flip('domain', d.id, on, on ? `能改 ${d.domain} 的解析了` : `已收回 ${d.domain}`) }} />
            </div>
          ))}
        </section>

        <p className="hint perm-foot">没给的，它要用时会在聊天里申请，你点「同意」就行；做事前问不问你，在聊天信息的「审核」里设。</p>
      </div>
    </div>
  )
}

function CredRow({ c, on, busy, onChange }: { c: Credential; on: boolean; busy: boolean; onChange: (on: boolean) => void }) {
  const ownerOnly = !c.aiAllowed
  const sub = [typeLabel(c.group, c.kind), c.user, c.scope].filter(Boolean).join(' · ')
  return (
    <div className={'perm-row' + (on ? ' on' : '')} title={ownerOnly ? '你设成了只有本人能用：打开会改成员工可以用（要验证本人）' : undefined}>
      <span className="perm-main">
        <b data-no-i18n="">{c.name}</b>
        <small><span data-no-i18n="">{sub}</span>{ownerOnly && <em>{' · 只有你能用'}</em>}</small>
      </span>
      <Tag>{c.env}</Tag>
      <Toggle on={on} onChange={(v) => { if (!busy) onChange(v) }} />
    </div>
  )
}
