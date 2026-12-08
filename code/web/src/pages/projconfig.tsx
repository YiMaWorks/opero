// 项目 → 配置：每个发布目标（环境）一份键值。普通值直接改；秘密（Token、密钥）存保险箱，只显示圆点，本人能查看、复制。
// 发布时 Opero 写进部署目录（默认 .env 里 Opero 管的那一段）；「现在下发」= 不发版只把配置写过去并重启服务。
// 后台 /api/workspaces/:id/config（code/server/src/projconfig.ts）；员工用 project_config 工具改，跟员工说一句就行。
import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import type { Workspace } from '../types'
import { useStore, toast } from '../store'
import { api, call } from '../live'
import { Empty, Section, Segmented, Tag } from '../components/ui'

interface Item { key: string; value?: string; secret?: boolean; cred?: string; credName?: string; part?: string; missing?: string; note?: string }
interface Target { id: string; name: string; env: string; prod: boolean; dir: string; service: string; file: string; format: 'env' | 'json'; items: Item[] }

export function ProjectConfigSection({ w }: { w: Workspace }) {
  const creds = useStore((s) => s.credentials)
  const [targets, setTargets] = useState<Target[] | null>(null)
  const [cur, setCur] = useState('')
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState('')
  const [shown, setShown] = useState<Record<string, string>>({})
  const load = () => api<{ targets: Target[] }>('GET', `/api/workspaces/${w.id}/config`).then((r) => { setTargets(r.targets); setCur((c) => (r.targets.some((t) => t.id === c) ? c : r.targets[0]?.id ?? '')) }).catch(() => setTargets([]))
  useEffect(() => { void load() }, [w.id, (w.deploys ?? []).length]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!targets || !targets.length) return null
  const t = targets.find((x) => x.id === cur) ?? targets[0]
  const raw = (items: Item[]) => items.map((x) => (x.cred ? { key: x.key, cred: x.cred, part: x.part, note: x.note } : { key: x.key, value: x.value ?? '', note: x.note }))
  const save = async (body: Record<string, unknown>, msg?: string) => {
    const r = await call<Omit<Target, 'id' | 'name' | 'env' | 'prod' | 'dir' | 'service'>>('PUT', `/api/workspaces/${w.id}/config/${t.id}`, body, msg)
    if (r) setTargets((ts) => ts!.map((x) => (x.id === t.id ? { ...x, ...r } : x)))
    return !!r
  }
  const setValue = (key: string, value: string) => save({ items: raw(t.items.map((x) => (x.key === key ? { ...x, value, cred: undefined, secret: false } : x))) })
  const remove = (key: string) => { if (confirm(`去掉 ${key}？下次发布（或现在下发）后，服务器上的配置里也没有它了`)) void save({ items: raw(t.items.filter((x) => x.key !== key)) }, '已去掉') }
  const reveal = async (key: string) => {
    if (shown[key] !== undefined) { setShown(({ [key]: _, ...rest }) => rest); return }
    const r = await call<{ value: string }>('POST', `/api/workspaces/${w.id}/config/${t.id}/reveal`, { key })
    if (r) setShown((s) => ({ ...s, [key]: r.value }))
  }
  const copy = async (key: string) => {
    const v = shown[key] ?? (await call<{ value: string }>('POST', `/api/workspaces/${w.id}/config/${t.id}/reveal`, { key }))?.value
    if (v === undefined) return
    navigator.clipboard?.writeText(v).then(() => toast(`已复制 ${key}`), () => toast('复制不了：点「查看」手动选中复制'))
  }
  const apply = async () => {
    if (!confirm(`把「${t.name}」的配置写到服务器${t.service ? `并重启 ${t.service}` : ''}？不用重新发版`)) return
    setBusy('apply')
    const r = await call<{ lines: string[] }>('POST', `/api/workspaces/${w.id}/config/${t.id}/apply`, {})
    setBusy('')
    if (r) toast(r.lines.join('；'))
  }
  return (
    <Section title="配置" right={targets.length > 1 ? <Segmented value={t.id} onChange={(v) => { setCur(v); setAdding(false) }} options={targets.map((x) => ({ value: x.id, label: x.name }))} /> : <span className="sub" data-no-i18n="">{t.name}</span>}>
      <p className="pcfg-hint">{t.dir ? `发布时写进 ${t.dir}/${t.file}${t.format === 'env' ? '（只动 Opero 那一段，别的行不动）' : ''}；也可以直接跟员工说「把 xxx 配成 …」` : '这个环境还没有部署目录：先在「发布」里设好，配置才知道写到哪'}{t.prod ? ' · 生产：员工改要你确认' : ''}</p>
      {t.items.map((x) => (
        <div key={x.key} className="pcfg-row">
          <span className="mono pcfg-key" data-no-i18n="">{x.key}</span>
          {x.cred
            ? <span className="pcfg-val secret">
              <span className="mono" data-no-i18n="">{shown[x.key] ?? '••••••••'}</span>
              <small>{x.missing ? <Tag tone="danger">{x.missing}</Tag> : <span data-no-i18n="">{`${x.credName ?? ''}${x.part ? `.${x.part}` : ''}`}</span>}</small>
            </span>
            : <input className="mono pcfg-input" defaultValue={x.value} key={`${t.id}-${x.key}-${x.value}`} onBlur={(e) => { if (e.target.value !== (x.value ?? '')) void setValue(x.key, e.target.value) }} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />}
          {x.cred && <button type="button" className="btn ghost sm" onClick={() => reveal(x.key)}>{shown[x.key] !== undefined ? '隐藏' : '查看'}</button>}
          {x.cred && <button type="button" className="btn ghost sm" onClick={() => copy(x.key)}>复制</button>}
          <button type="button" className="btn ghost sm icon" title="去掉" onClick={() => remove(x.key)}><X size={15} /></button>
        </div>
      ))}
      {!t.items.length && !adding && <Empty>还没有配置：加上 AppID、Token、接口地址这些，发布时自动写进服务器；或者跟员工说一句让它配</Empty>}
      {adding
        ? <AddItem creds={creds} onCancel={() => setAdding(false)} onAdd={async (it, gen) => {
          if (t.items.some((x) => x.key === it.key)) { toast(`已经有 ${it.key} 了`); return }
          if (gen) {
            const r = await call<Omit<Target, 'id' | 'name' | 'env' | 'prod' | 'dir' | 'service'>>('POST', `/api/workspaces/${w.id}/config/${t.id}/gen`, { key: it.key, length: gen }, `已生成 ${it.key}，点「复制」拿去别的平台粘贴`)
            if (r) { setTargets((ts) => ts!.map((x) => (x.id === t.id ? { ...x, ...r } : x))); setAdding(false) }
            return
          }
          if (await save({ items: [...raw(t.items), it] }, '已加上')) setAdding(false)
        }} />
        : <div className="pad pcfg-acts"><button className="btn default sm" onClick={() => setAdding(true)}>+ 加一项</button>{t.items.length > 0 && t.dir && <button className="btn ghost sm" disabled={busy === 'apply'} onClick={apply}>{busy === 'apply' ? '在下发…' : t.service ? '现在下发并重启' : '现在下发'}</button>}</div>}
    </Section>
  )
}

function AddItem({ creds, onAdd, onCancel }: { creds: { id: string; name: string; meta?: Record<string, string> }[]; onAdd: (it: { key: string; value?: string; cred?: string; part?: string }, gen?: number) => void; onCancel: () => void }) {
  const [key, setKey] = useState('')
  const [mode, setMode] = useState<'value' | 'gen' | 'cred'>('value')
  const [value, setValue] = useState('')
  const [len, setLen] = useState('32')
  const [cred, setCred] = useState('')
  const [part, setPart] = useState('')
  const parts = creds.find((c) => c.id === cred)?.meta?.parts?.split(',').filter(Boolean) ?? []
  const ok = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && (mode !== 'cred' || (cred && (!parts.length || part)))
  return (
    <div className="pad pcfg-form">
      <div className="pcfg-form-row">
        <input className="mono" value={key} onChange={(e) => setKey(e.target.value.trim())} placeholder="名字，比如 WX_TOKEN" autoFocus />
        <Segmented value={mode} onChange={setMode} options={[{ value: 'value', label: '填值' }, { value: 'gen', label: '生成随机的' }, { value: 'cred', label: '用凭证' }]} />
      </div>
      {mode === 'value' && <input className="mono" value={value} onChange={(e) => setValue(e.target.value)} placeholder="值（不是秘密的：AppID、接口地址…；秘密的用「生成随机的」或「用凭证」）" />}
      {mode === 'gen' && <div className="pcfg-form-row"><span className="sub">位数</span><select className="ctl-select" value={len} onChange={(e) => setLen(e.target.value)}>{['16', '32', '43', '64'].map((n) => <option key={n} value={n}>{n === '43' ? '43（EncodingAESKey）' : n === '32' ? '32（Token 等）' : n}</option>)}</select><span className="sub">字母数字，存进保险箱；加好后点「复制」</span></div>}
      {mode === 'cred' && (
        <div className="pcfg-form-row">
          <select className="ctl-select" value={cred} onChange={(e) => { setCred(e.target.value); setPart('') }}><option value="">选一个凭证</option>{creds.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          {parts.length > 0 && <select className="ctl-select" value={part} onChange={(e) => setPart(e.target.value)}><option value="">哪一样</option>{parts.map((p) => <option key={p} value={p}>{p}</option>)}</select>}
        </div>
      )}
      <div className="pcfg-form-row"><span className="pcfg-grow" /><button className="btn ghost sm" onClick={onCancel}>取消</button>
        <button className="btn primary sm" disabled={!ok} onClick={() => onAdd(mode === 'cred' ? { key, cred, ...(part ? { part } : {}) } : { key, value }, mode === 'gen' ? Number(len) : undefined)}>加上</button></div>
    </div>
  )
}
