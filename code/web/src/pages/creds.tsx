// 凭证管理：按分类列出来；新增 = 选分类 → 选类型 → 照着步骤去那个平台拿（有直达按钮）→ 贴进来 → 测试连接 → 保存。
// 谁能用不在这里定：在员工资料「能用的凭证」里勾（EmployeeCredsSection）。
import { SmsTry } from '../components/SmsTry'
import { useMemo, useState } from 'react'
import type { Credential, CredGroup, Employee } from '../types'
import { toast, useStore } from '../store'
import { call } from '../live'
import { CRED_META, fillUrl, groupMeta, typeLabel, typeMeta, type CredType } from '../credmeta'
import { parseConn, type ConnInfo } from '../connstr'
import { Drawer, Empty, Field, PageHeader, Row, Section, Segmented, Tag, Toggle } from '../components/ui'
import { IconPlus } from '../components/icons'
import { headNav, type PageProps } from './nav'
import { EnvPicker, envTone } from './live'
import { SignCertFields } from './live3'
import { EmpName } from '../components/EmpName'

/** 目录里没有的类型（消息渠道里存的、以前存的）：照原样能改 */
const GENERIC: CredType = { kind: '', fields: [], user: { label: '用户名 / 附加密钥', optional: true }, secret: { label: '值' }, guide: { steps: ['这是以前存的或别处（消息渠道）存的凭证：值加密存着，要换就贴新的'] } }
/** 分类的颜色（卡片上的图标） */
const GROUP_COLOR: Record<string, string> = { 代码仓库: '#5B4FE9', 数据库: '#0EA5E9', 服务器: '#10B981', 云账号: '#F59E0B', AI: '#8B5CF6', 签名证书: '#EC4899', 支付: '#07C160', 消息渠道: '#14B8A6', 其它: '#64748B' }
type TestRes = { ok: boolean; msg: string; user?: string; details?: { title: string; items: string[]; total?: number }[]; write?: boolean | null }
/** 贴的连接串是别的类型：先换类型（表单会重建），拆出来的值带过去 */
let carry: ConnInfo | null = null

const copy = (t: string) => { navigator.clipboard?.writeText(t).catch(() => {}); toast('已复制') }
const usersOf = (emps: Employee[], id: string) => emps.filter((e) => e.creds?.includes(id))

function StatusTag({ c }: { c: Credential }) {
  if (!c.test) return null
  return c.test.ok ? <Tag tone="ok">能用</Tag> : <Tag tone="danger">连不上</Tag>
}

// ======================= 列表 =======================
export function LiveCredentialsPage({ params, nav }: PageProps) {
  const list = useStore((s) => s.credentials)
  const emps = useStore((s) => s.employees)
  const [tab, setTab] = useState<string>(params.group ?? '全部')
  const groups = CRED_META.filter((g) => !g.goto)
  const shown = tab === '全部' ? list : list.filter((c) => c.group === tab)
  return (
    <div className="page">
      <PageHeader title="凭证" sub="密码、令牌加密存着；员工用的时候 Opero 代它去连，明文不给 AI" {...headNav(nav)}
        right={<button className="btn primary sm" onClick={() => nav.push({ page: 'credentialEdit', params: tab === '全部' ? {} : { group: tab } })}><IconPlus /> 新增凭证</button>} />
      <div className="page-body">
        <div className="pad chips">
          {['全部', ...groups.map((g) => g.group)].map((g) => {
            const n = g === '全部' ? list.length : list.filter((c) => c.group === g).length
            return <button key={g} className={'chip' + (tab === g ? ' on' : '')} onClick={() => setTab(g)}>{g}{n ? ` · ${n}` : ''}</button>
          })}
        </div>
        {tab !== '全部' && <p className="pad sub">{groupMeta(tab)?.desc}</p>}
        {shown.length === 0 && (
          <div className="pad">
            <Empty>{tab === '全部' ? '还没有凭证' : `还没有「${tab}」凭证`}</Empty>
            <div className="row-actions center"><button className="btn primary" onClick={() => nav.push({ page: 'credentialEdit', params: tab === '全部' ? {} : { group: tab } })}><IconPlus /> 新增{tab === '全部' ? '凭证' : `「${tab}」凭证`}</button></div>
          </div>
        )}
        {(tab === '全部' ? groups.map((g) => g.group as string).concat(['消息渠道']) : [tab]).map((g) => {
          const items = shown.filter((c) => c.group === g)
          if (!items.length) return null
          return (
            <Section key={g} title={tab === '全部' ? g : undefined}>
              {items.map((c) => {
                const us = usersOf(emps, c.id)
                return (
                  <Row key={c.id} chevron onClick={() => nav.push({ page: 'credentialEdit', params: { id: c.id } })}
                    title={<>{c.name} <Tag tone={envTone(c.env)}>{c.env}</Tag> <StatusTag c={c} /> {!c.aiAllowed && <Tag>只有你能用</Tag>}</>}
                    sub={`${typeLabel(c.group, c.kind)} · ${!c.aiAllowed ? '员工不能用' : us.length ? `给 ${us.map((e) => e.name).join('、')} 用` : '还没给员工用'}${c.meta?.derived ? ` · ${originText(c, list, emps)}` : ''}`} />
                )
              })}
            </Section>
          )
        })}
      </div>
    </div>
  )
}

// ======================= 新增 / 编辑 =======================
export function LiveCredentialEditPage({ params, nav }: PageProps) {
  const existing = useStore((s) => s.credentials.find((x) => x.id === params.id))
  const emps = useStore((s) => s.employees)
  // 卡片上的分类不对（比如以前把支付写在「其它」里）：按类型名找到它真正在的分类
  const [group, setGroup] = useState<CredGroup | ''>(existing?.group ?? ((params.kind && !typeMeta(String(params.group ?? ''), params.kind) ? CRED_META.find((g) => g.types.some((t) => t.kind === params.kind))?.group : undefined) ?? (params.group as CredGroup)) ?? '')
  const gm = group ? groupMeta(group) : undefined
  // 员工要的这一类 Opero 还没有表单：照它在卡片里说的「要哪几样」出输入框（秘密的加密存成好几样）
  const dyn = useMemo(() => dynamicType(String(params.kind ?? ''), params.fields), [params.kind, params.fields])
  const [kind, setKind] = useState<string>(existing?.kind ?? (gm?.types.find((x) => x.kind.toLowerCase() === String(params.kind ?? '').toLowerCase())?.kind) ?? dyn?.kind ?? gm?.types[0]?.kind ?? '')
  const t = group ? typeMeta(group, kind) ?? (dyn && dyn.kind === kind ? dyn : undefined) ?? (existing ? partsType(existing) ?? GENERIC : undefined) : undefined

  // ---- 第一步：选分类 ----
  if (!group || !gm) {
    return (
      <div className="page">
        <PageHeader title="新增凭证" sub="先选是哪一类" {...headNav(nav)} />
        <div className="page-body">
          <div className="tiles">
            {CRED_META.map((g) => (
              <button key={g.group} className="tile" onClick={() => {
                if (g.goto) { nav.push({ page: g.goto.page }); return }
                setGroup(g.group); setKind(g.types[0]?.kind ?? '')
              }}>
                <span className="tile-head"><span className="tile-ico" style={{ background: `color-mix(in srgb, ${GROUP_COLOR[g.group] ?? '#5B4FE9'} 14%, transparent)`, color: GROUP_COLOR[g.group] ?? '#5B4FE9' }}>{g.group.slice(0, 1)}</span><b>{g.group}</b></span>
                <span className="sub">{g.desc}</span>
                <span className="tile-n">{g.goto ? g.goto.label : g.types.map((x) => x.label ?? x.kind).slice(0, 5).join(' · ') + (g.types.length > 5 ? ' …' : '')}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    )
  }
  return <CredForm key={`${group}/${kind}`} existing={existing} group={group} kind={kind} t={t} setKind={setKind} back={() => (existing || params.group ? nav.back() : setGroup(''))} nav={nav} emps={emps} req={params.req} dyn={dyn} />
}

/** 随机字母数字（浏览器自己的安全随机数；不经网络） */
function randomKey(n: number): string {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  const out: string[] = []
  while (out.length < n) { const b = crypto.getRandomValues(new Uint8Array(n * 2)); for (const x of b) if (x < 4 * A.length && out.length < n) out.push(A[x % A.length]) }
  return out.join('')
}

/** 员工在要凭证的卡片里说的「要哪几样」→ 一个临时的凭证类型（不是秘密的当普通字段，秘密的当好几样） */
function dynamicType(kind: string, raw?: string): CredType | undefined {
  if (!kind || !raw) return undefined
  let list: { key: string; label: string; secret?: boolean; multiline?: boolean; optional?: boolean; hint?: string }[] = []
  try { list = JSON.parse(raw) } catch { return undefined }
  const sec = list.filter((f) => f.secret)
  if (!list.length || !sec.length) return undefined
  return {
    kind, fields: list.filter((f) => !f.secret).map((f) => ({ key: f.key, label: f.label, optional: f.optional, hint: f.hint })),
    secret: { label: sec[0].label },
    parts: sec.map((f) => ({ key: f.key, label: f.label, multiline: f.multiline, file: f.multiline, optional: f.optional, hint: f.hint })),
    guide: { steps: ['按员工在卡片里写的去对应的平台拿这几样，贴进来', '秘密的几样加密存在一个凭证里，员工用的时候写 {{secret:名字.哪一样}}，看不到值', '不是秘密的（账号、ID 这类）员工能看到'] },
  }
}
/** 存好的、存了好几样的凭证（Opero 没有它的表单）：照存着的那几样出输入框，改的时候能单独换一样 */
function partsType(c: Credential): CredType | undefined {
  const keys = c.meta?.parts?.split(',').filter(Boolean) ?? []
  if (!keys.length) return undefined
  return { kind: c.kind, fields: Object.keys(c.meta ?? {}).filter((k) => !['parts', 'derived', 'parent', 'by', 'ws'].includes(k)).map((k) => ({ key: k, label: k, optional: true })), secret: { label: keys[0] }, parts: keys.map((k) => ({ key: k, label: k, optional: true })), guide: { steps: ['存了好几样：要换哪一样就只填那一样，别的不动'] } }
}

/** 派生凭证的来历：用哪个管理员账号开的、哪个员工要的 */
function originText(c: Credential, creds: Credential[], emps: Employee[]): string {
  const m = c.meta ?? {}
  const p = m.parent ? creds.find((x) => x.id === m.parent)?.name ?? '已删掉的账号' : ''
  const by = m.by ? emps.find((e) => e.id === m.by)?.name : ''
  const what = m.derived === 'db' ? `用「${p}」开的${m.access === 'ro' ? '只读' : '读写'}账号`
    : m.derived === 'ssh' ? 'Opero 生成的 SSH 密钥（公钥挂在目标服务器上）'
      : m.derived === 'deploy' ? `Opero 挂到仓库上的${m.write ? '能推送' : '只读'}部署密钥`
        : m.derived === 'android' ? 'Opero 生成的安卓签名证书' : '随机生成的密钥'
  return by ? `${what} · ${by} 要的` : what
}

/** 员工要凭证、你手里已经有合用的：直接给它用（同类型的排前面），不用再新加一个 */
function UseExisting({ req, group, kind, done }: { req: string; group: CredGroup; kind: string; done: () => void }) {
  const msg = useStore((s) => Object.values(s.messages).flat().find((m) => m.id === req))
  const creds = useStore((s) => s.credentials)
  const emp = useStore((s) => s.employees.find((e) => e.id === String((msg?.card?.data.credReq as { emp?: string } | undefined)?.emp ?? '')))
  const [busy, setBusy] = useState('')
  if (!msg?.card || msg.card.state !== 'open' || !emp) return null
  const mine = new Set(emp.creds ?? [])
  const list = creds.filter((c) => c.group === group && !mine.has(c.id))
    .sort((a, b) => Number(b.kind.toLowerCase() === kind.toLowerCase()) - Number(a.kind.toLowerCase() === kind.toLowerCase()))
  if (!list.length) return null
  const use = async (id: string, name: string) => {
    setBusy(id)
    const r = await call('POST', `/api/messages/${req}/action`, { action: 'use', cred: id }, `已把「${name}」给 ${emp.name} 用，它接着做`)
    setBusy('')
    if (r) done()
  }
  return (
    <div className="use-existing">
      <b>{`已经有合用的？直接给 ${emp.name} 用`}</b>
      <span className="sub">{`它要的是新的「${kind || group}」凭证；手里已经有的，点一下就给它，不用再加`}</span>
      {list.map((c) => (
        <div key={c.id} className="use-existing-row">
          <span className="row-main"><span data-no-i18n="">{c.name}</span><small>{`${c.kind}${c.user ? ` · ${c.user}` : ''}${c.aiAllowed ? '' : ' · 只有你能用（给它要验证本人）'}`}</small></span>
          <button className="btn default sm" disabled={!!busy} onClick={() => use(c.id, c.name)}>{busy === c.id ? '…' : '给它用'}</button>
        </div>
      ))}
      <span className="sub">都不合用就在下面新加一个</span>
    </div>
  )
}

function CredForm({ existing, group, kind, t, setKind, back, nav, emps, req, dyn }: {
  existing?: Credential; group: CredGroup; kind: string; t?: CredType; setKind: (k: string) => void; back: () => void; nav: PageProps['nav']; emps: Employee[]; req?: string; dyn?: CredType
}) {
  const gm = groupMeta(group)!
  const source = useStore((s) => s.dataSources.find((d) => d.credential === existing?.id))
  const [carried] = useState(() => { const c = carry; carry = null; return c })
  const initMeta = () => Object.fromEntries((t?.fields ?? []).map((f) => [f.key, (carried as Record<string, string | undefined> | null)?.[f.key] ?? existing?.meta?.[f.key] ?? f.def ?? '']))
  const [meta, setMeta] = useState<Record<string, string>>(initMeta)
  const [user, setUser] = useState(carried?.user ?? existing?.user ?? (t?.user && t.user !== 'auto' ? t.user.def ?? '' : ''))
  const [secret, setSecret] = useState(carried?.password ?? '')
  const [parts, setParts] = useState<Record<string, string>>({})
  const [shownGen, setShownGen] = useState<Record<string, boolean>>({})
  const [conn, setConn] = useState('')
  // 贴连接串：认出来就拆进下面各格（类型不对先换类型）
  const pasteConn = (v: string) => {
    setConn(v)
    const c = parseConn(v)
    if (!c) return
    if (c.kind && c.kind !== kind && groupMeta(group)?.types.some((x) => x.kind === c.kind)) { carry = c; setKind(c.kind); return }
    setMeta((m) => ({ ...m, ...(c.host ? { host: c.host } : {}), ...(c.port ? { port: c.port } : {}), ...(c.db ? { db: c.db } : {}) }))
    if (c.user) setUser(c.user)
    if (c.password) setSecret(c.password)
    toast(`认出来了：${[c.kind, c.host, c.db].filter(Boolean).join(' · ')}${c.password ? '，密码也填好了' : '，密码要自己填'}`)
  }
  const [name, setName] = useState(existing?.name ?? '')
  const [env, setEnv] = useState(existing?.env ?? '生产')
  const [aiAllowed, setAiAllowed] = useState(existing?.aiAllowed ?? true)
  const [writable, setWritable] = useState(source?.writable ?? false)
  const [test, setTest] = useState<TestRes | null>(existing?.test ? { ok: existing.test.ok, msg: existing.test.msg, details: existing.test.details } : null)
  const [busy, setBusy] = useState('')
  const [shown, setShown] = useState<string | null>(null)
  const isDbSql = group === '数据库' && ['MySQL', 'MariaDB', 'PostgreSQL', 'SQL Server', 'Oracle'].includes(kind)
  const body = () => ({ group, kind, meta, user: t?.user === 'auto' ? undefined : user, secret: t?.parts ? undefined : secret || undefined, ...(t?.parts ? { secretParts: parts } : {}), name: name.trim() || undefined, env, aiAllowed, ...(isDbSql ? { writable } : {}) })
  const missing = (t?.fields ?? []).filter((f) => !f.optional && !meta[f.key]?.trim()).map((f) => f.label)
    .concat(t?.user && t.user !== 'auto' && !t.user.optional && !user.trim() ? [t.user.label] : [])
    .concat(t?.parts ? (existing ? [] : t.parts.filter((p) => !p.optional && !parts[p.key]?.trim()).map((p) => p.label)) : !existing && !secret ? [t?.secret.label ?? '值'] : [])

  const runTest = async () => {
    if (missing.length) { toast(`先填：${missing.join('、')}`); return }
    setBusy('test'); setTest(null)
    const r = await call<TestRes>('POST', '/api/credentials/test', { ...body(), id: existing?.id })
    setBusy('')
    if (r) setTest(r)
  }
  const save = async () => {
    if (missing.length) { toast(`先填：${missing.join('、')}`); return }
    setBusy('save')
    const r = await call<Credential>(existing ? 'PUT' : 'POST', existing ? `/api/credentials/${existing.id}` : '/api/credentials', body())
    setBusy('')
    if (!r) return
    toast(r.test && !r.test.ok ? `已保存，但测试没通过：${r.test.msg}` : '已加密保存')
    // 代码仓库：存好直接用它接入项目；其它回去
    if (!existing && group === '代码仓库' && r.test?.ok) nav.push({ page: 'workspaceAdd', params: { credential: r.id } })
    else nav.back()
  }
  const reveal = async () => {
    if (shown !== null) { setShown(null); return }
    const r = await call<{ value: string }>('POST', `/api/credentials/${existing!.id}/reveal`)
    if (r) setShown(r.value)
  }
  const dbAcct = existing?.meta?.derived === 'db'
  const remote = ['db', 'ssh', 'deploy'].includes(existing?.meta?.derived ?? '')
  const allCreds = useStore((st) => st.credentials)
  const remove = async () => {
    if (!existing || !confirm(`删掉「${existing.name}」？${dbAcct ? `这是 Opero 开的库账号：库里的账号 ${existing.user} 也一起删掉（库和数据不动）；` : existing.meta?.derived === 'ssh' ? '目标服务器上的这把公钥一起摘掉；' : existing.meta?.derived === 'deploy' ? '仓库上的这个部署密钥一起摘掉；' : ''}${group === '数据库' ? '「数据」里的这个库也会去掉；' : ''}用到它的服务器 / 仓库会连不上，员工那边的授权也会去掉`)) return
    const r = await call<{ ok: boolean; note?: string }>('DELETE', `/api/credentials/${existing.id}${remote ? '?cleanup=1' : ''}`)
    if (r) { toast(r.note ? `已删除：${r.note}` : '已删除'); nav.back() }
  }
  const copyCred = async () => {
    if (!existing) return
    const name = prompt('副本叫什么？（比如写上给哪个项目用）', `${existing.name}（副本）`)
    if (name === null) return
    const r = await call<{ id: string; name: string }>('POST', `/api/credentials/${existing.id}/copy`, { name: name.trim() || undefined }, '已复制')
    if (r) nav.push({ page: 'credentialEdit', params: { id: r.id } })
  }
  // Opero 开的（派生凭证）：换密码 / 换值（库账号在库里一起改）
  const rotate = async () => {
    if (!existing || !confirm(dbAcct ? `给「${existing.name}」换个新密码？库里一起改；用旧密码的服务（.env 里的）要马上改成新的，不然连不上` : existing.meta?.derived === 'secret' ? `给「${existing.name}」换个新值？用旧值的地方要马上改` : `给「${existing.name}」换一对新密钥？旧的马上摘掉，用旧私钥的机器要换成新的`)) return
    await call('POST', `/api/credentials/${existing.id}/rotate`, undefined, '已换好：记得让员工把用到它的配置重新写一遍')
  }
  const link = t?.guide.link ? fillUrl(t.guide.link.url, meta, t) : ''
  const users = existing ? usersOf(emps, existing.id) : []

  return (
    <div className="page">
      <PageHeader title={existing ? existing.name : `新增「${group}」凭证`} sub={existing ? `${group} · ${typeLabel(group, kind)}` : gm.desc} onBack={back}
        right={<button className="btn primary sm" disabled={busy === 'save'} onClick={save}>{busy === 'save' ? '保存中…' : '保存'}</button>} />
      <div className="page-body form">
        {!existing && req && <UseExisting req={req} group={group} kind={kind} done={back} />}
        {gm.note && <div className="banner b-info">{gm.note}</div>}
        {(!existing || !typeMeta(group, kind)) && gm.types.length > 1 && (
          <Field label="类型">
            <div className="chips">{[...(dyn && !typeMeta(group, dyn.kind) ? [dyn] : []), ...gm.types].map((x) => <button key={x.kind} type="button" className={'chip' + (x.kind === kind ? ' on' : '')} onClick={() => setKind(x.kind)}>{x.label ?? x.kind}</button>)}</div>
          </Field>
        )}

        {t && (
          <div className="cred-guide">
            <b>怎么拿</b>
            {t.guide.link && (link
              ? <a className="btn primary" href={link} target="_blank" rel="noreferrer">{t.guide.link.label} ↗</a>
              : <p className="field-hint">先在下面填地址，这里会出现直达按钮</p>)}
            <ol className="exec-howto">{t.guide.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
            {t.guide.perms && <p className="field-hint">要给的权限：{t.guide.perms}</p>}
            {t.guide.snippet && (
              <div className="cred-snippet">
                <div className="cred-snippet-head"><span>{t.guide.snippet.label}</span><button type="button" className="btn ghost sm" onClick={() => copy(t.guide.snippet!.code.split('{db}').join(meta.db || (/MySQL|MariaDB/.test(kind) ? '*' : '库名')))}>复制</button></div>
                <pre className="console small" data-no-i18n="">{t.guide.snippet.code.split('{db}').join(meta.db || (/MySQL|MariaDB/.test(kind) ? '*' : '库名'))}</pre>
              </div>
            )}
          </div>
        )}

        {group === '签名证书' ? <SignCertFields key={kind} kind={kind} onChange={setSecret} /> : t && (
          <>
            {group === '数据库' && !existing && (
              <Field label="连接串（有就贴，没有跳过）" hint="项目配置里那一串：mysql://用户:密码@地址:3306/库、jdbc:…、Server=…;Database=…、mysql -h … 都认，贴进来自动拆到下面">
                <input className="mono" value={conn} onChange={(e) => pasteConn(e.target.value)} placeholder="mysql://user:pass@10.0.0.5:3306/shop" autoComplete="off" spellCheck={false} />
              </Field>
            )}
            {t.fields.length > 0 && (
              <div className="inline-form">
                {t.fields.map((f) => (
                  <Field key={f.key} label={f.optional ? `${f.label}（可选）` : f.label} hint={f.hint}>
                    <input value={meta[f.key] ?? ''} onChange={(e) => setMeta((m) => ({ ...m, [f.key]: e.target.value }))} placeholder={f.placeholder ?? f.def} inputMode={f.numeric ? 'numeric' : undefined} autoComplete="off" />
                  </Field>
                ))}
              </div>
            )}
            {t.user && t.user !== 'auto' && (
              <Field label={t.user.optional ? `${t.user.label}（可选）` : t.user.label}>
                <input value={user} onChange={(e) => setUser(e.target.value)} placeholder={t.user.placeholder} autoComplete="off" />
              </Field>
            )}
            {t.user === 'auto' && existing?.user && <Row title="账号" right={existing.user} sub="测试时自动认出来的" />}
            {t.parts && t.parts.map((p) => (
              <Field key={p.key} label={existing ? `${p.label}（留空 = 不改）` : p.label} hint={p.hint}>
                {p.gen ? (
                  <div className="gen-row">
                    <input type={shownGen[p.key] ? 'text' : 'password'} className="mono" value={parts[p.key] ?? ''} onChange={(e) => setParts({ ...parts, [p.key]: e.target.value })} placeholder={p.placeholder ?? '••••••••'} autoComplete="new-password" />
                    <button type="button" className="btn default sm" onClick={() => { const v = randomKey(p.gen!); setParts({ ...parts, [p.key]: v }); setShownGen({ ...shownGen, [p.key]: true }) }}>生成一个</button>
                    {!!parts[p.key] && <button type="button" className="btn ghost sm" onClick={() => { navigator.clipboard?.writeText(parts[p.key]).then(() => toast('已复制：去商户平台粘贴，再回来点「保存」'), () => toast('复制不了：手动选中复制')) }}>复制</button>}
                  </div>
                ) : p.multiline
                  ? <textarea className="mono code-edit" rows={4} value={parts[p.key] ?? ''} onChange={(e) => setParts({ ...parts, [p.key]: e.target.value })} placeholder={p.placeholder} />
                  : <input type="password" value={parts[p.key] ?? ''} onChange={(e) => setParts({ ...parts, [p.key]: e.target.value })} placeholder={p.placeholder ?? '••••••••'} autoComplete="new-password" />}
                {p.file && <label className="btn ghost sm part-file">从文件读<input type="file" hidden onChange={async (e) => {
                  const f = e.target.files?.[0]
                  e.target.value = ''
                  if (!f) return
                  if (f.size > 64 * 1024) { toast('文件太大，不像密钥'); return }
                  const v = await f.text()
                  setParts((x) => ({ ...x, [p.key]: v }))
                }} /></label>}
              </Field>
            ))}
            {t.parts && <p className="field-hint">{`都加密存在一个凭证里；员工用其中一样写 {{secret:名字.${t.parts.map((p) => p.key).join(' / ')}}}，看不到值。`}</p>}
            {!t.parts && <Field label={existing ? `${t.secret.label}（留空 = 不改）` : t.secret.label} hint="加密存起来；员工要用时由 Opero 代它去连，明文不给 AI">
              {t.secret.multiline
                ? <textarea className="mono code-edit" rows={5} value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={t.secret.placeholder} />
                : <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={t.secret.placeholder ?? '••••••••'} autoComplete="new-password" />}
            </Field>}
            {!t.parts && t.secret.file && (
              <label className="btn ghost sm">从文件读<input type="file" hidden onChange={async (e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (!f) return
                if (f.size > 64 * 1024) { toast('文件太大，不像密钥'); return }
                setSecret(await f.text())
              }} /></label>
            )}
          </>
        )}

        {t?.testable && (
          <div className="row-actions start">
            <button className="btn default" disabled={!!busy} onClick={runTest}>{busy === 'test' ? '在连…' : '测试连接'}</button>
          </div>
        )}
        {test && <div className={'banner ' + (test.ok ? 'b-ok' : 'b-warn')}>{test.ok ? '✓ ' : '没通过：'}{test.msg}</div>}
        {test?.ok && test.details?.map((d) => (
          <div key={d.title} className="cred-read">
            <b>{d.title}</b>
            <ul data-no-i18n="">{d.items.map((x) => <li key={x}>{x}</li>)}</ul>
            {d.total && <span className="sub">还有 {d.total - d.items.length} 个没列出来</span>}
          </div>
        ))}
        {isDbSql && test?.ok && test.write === true && !writable && <p className="field-hint">这个账号其实能改数据：建议给员工换一个只读账号（上面有建账号的语句），或者保持「允许改数据」关着，员工就只能查</p>}

        {isDbSql && (
          <div className="lrow boxed">
            <span className="row-main"><span className="row-title">允许改数据</span><span className="row-sub">关着 = 只能查（推荐：给生产库接只读账号）；开着员工改数据也要你点确认</span></span>
            <Toggle on={writable} onChange={setWritable} />
          </div>
        )}
        <Field label="名字（可选）" hint="不填自动起，比如「MySQL · 10.0.0.5/shop」「GitHub · 你的账号」"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="自动起" /></Field>
        <Field label="环境标签"><EnvPicker value={env} onChange={setEnv} /></Field>
        <div className="lrow boxed">
          <span className="row-main"><span className="row-title">允许 AI 员工使用</span><span className="row-sub">关掉 = 只有你本人能用；开着也要在员工资料「能用的凭证」里给那个员工勾上</span></span>
          <Toggle on={aiAllowed} onChange={setAiAllowed} />
        </div>

        {existing && (
          <Section title="谁在用">
            {users.length
              ? users.map((e) => <Row key={e.id} title={<EmpName e={e} />} sub={e.title} chevron onClick={() => nav.push({ page: 'employee', params: { id: e.id } })} />)
              : <Empty>还没给员工用：打开员工资料 →「能用的凭证」勾上它</Empty>}
            {!users.length && emps.length > 0 && <div className="pad chips">{emps.map((e) => <button key={e.id} className="chip" onClick={() => nav.push({ page: 'employee', params: { id: e.id } })}>{e.name} ›</button>)}</div>}
          </Section>
        )}
        {existing && group === '短信' && <SmsTry cred={existing} />}
        {existing && group === '代码仓库' && (
          <div className="row-actions start"><button className="btn default" onClick={() => nav.push({ page: 'workspaceAdd', params: { credential: existing.id } })}>用它接入一个仓库</button></div>
        )}
        {existing?.meta?.derived && (
          <Section title="来历">
            <Row title={originText(existing, allCreds, emps)}
              sub={dbAcct ? `库 ${existing.meta.db ?? ''} · 账号 ${existing.user ?? ''} · 密码 Opero 随机生成，员工看不到`
                : existing.meta.derived === 'deploy' ? `${existing.meta.sshUrl ?? ''} · 私钥员工看不到`
                  : existing.meta.derived === 'android' ? '以后不能换：换了已经装了 App 的手机装不上新版本；要另外备份就在下面「明文」里查看'
                    : existing.meta.derived === 'ssh' ? `${existing.user ?? ''}@${existing.meta.host ?? ''} · 私钥员工看不到` : '值由 Opero 随机生成，员工看不到'}
              right={existing.meta.derived === 'android' ? undefined : <button className="btn default sm" onClick={rotate}>{dbAcct ? '换密码' : existing.meta.derived === 'secret' ? '换个值' : '换一对密钥'}</button>} />
          </Section>
        )}
        {existing && (
          <Section title="明文">
            <Row title={shown !== null ? <span className="mono small" data-no-i18n="">{shown || '（空）'}</span> : '••••••••••••'} right={<button className="btn default sm" onClick={reveal}>{shown !== null ? '隐藏' : '查看'}</button>} />
          </Section>
        )}
        {/* 复制一份给别的项目用：值一样，换个名字；员工授权不带过去（要谁用再在员工那边勾） */}
        {existing && (
          <Section title="复制">
            <Row title="复制一份" sub="值和字段都一样，换个名字给别的项目用；员工授权不带过去" right={<button className="btn default sm" onClick={copyCred}>复制</button>} />
          </Section>
        )}
        {existing && (
          <Section>
            <Row title="删掉这个凭证" danger onClick={remove} />
          </Section>
        )}
        <p className="hint">看明文、删除要先验证本人；新增、修改直接存，都记进操作记录。</p>
      </div>
    </div>
  )
}

// ======================= 员工资料：能用的凭证 =======================
// 员工资料里只列给了的；「授权凭证」从右边滑出全部凭证（能搜、按分类筛），勾好点确定。凭证再多也不挤
export function EmployeeCredsSection({ e, nav }: { e: Employee; nav: PageProps['nav'] }) {
  const creds = useStore((s) => s.credentials)
  const [open, setOpen] = useState(false)
  const mine = creds.filter((c) => (e.creds ?? []).includes(c.id))
  const save = (p: Partial<Pick<Employee, 'creds' | 'credGroups'>>) => call('PUT', `/api/employees/${e.id}`, { ...e, ...p }, '已保存')
  return (
    <Section title={`能用的凭证 · ${mine.length}`} right={<button className="btn ghost sm" onClick={() => setOpen(true)}>授权凭证</button>}>
      {mine.length === 0 && <Empty>还没给它凭证：点右上角「授权凭证」选</Empty>}
      {mine.map((c) => (
        <Row key={c.id} title={<>{c.name} {!c.aiAllowed && <Tag>只有你能用</Tag>}</>} sub={`${c.group} · ${typeLabel(c.group, c.kind)}`}
          right={<button className="btn ghost sm" onClick={() => save({ creds: (e.creds ?? []).filter((x) => x !== c.id) })}>收回</button>} />
      ))}
      {(e.credGroups ?? []).length > 0 && <p className="hint">以后新加的「{(e.credGroups ?? []).join('、')}」凭证会自动给它</p>}
      {open && <CredPicker e={e} onClose={() => setOpen(false)} onSave={(p) => { void save(p); setOpen(false) }} onManage={() => { setOpen(false); nav.push({ page: 'credentials' }) }} />}
    </Section>
  )
}

function CredPicker({ e, onClose, onSave, onManage }: { e: Employee; onClose: () => void; onSave: (p: Partial<Pick<Employee, 'creds' | 'credGroups'>>) => void; onManage: () => void }) {
  const creds = useStore((s) => s.credentials)
  const [sel, setSel] = useState<string[]>(e.creds ?? [])
  const [auto, setAuto] = useState<string[]>(e.credGroups ?? [])
  const [q, setQ] = useState('')
  const [g, setG] = useState('全部')
  const groups = ['全部', ...CRED_META.map((x) => x.group as string).filter((x) => creds.some((c) => c.group === x))]
  const shown = creds.filter((c) => (g === '全部' || c.group === g) && (!q || `${c.name} ${c.kind} ${c.group}`.toLowerCase().includes(q.toLowerCase())))
  const toggle = (id: string) => setSel((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]))
  return (
    <Drawer title={`给「${e.name}」授权凭证`} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onManage}>管理凭证</button><span className="grow" /><button className="btn ghost" onClick={onClose}>取消</button><button className="btn primary" onClick={() => onSave({ creds: sel, credGroups: auto })}>确定（{sel.length}）</button></>}>
      <input value={q} onChange={(ev) => setQ(ev.target.value)} placeholder={`搜 ${creds.length} 个凭证`} autoFocus />
      <div className="chips">{groups.map((x) => <button key={x} type="button" className={'chip' + (g === x ? ' on' : '')} onClick={() => setG(x)}>{x}</button>)}</div>
      {shown.length === 0 && <Empty>没有符合的凭证</Empty>}
      {shown.map((c) => (
        <label key={c.id} className="pick-check" title={c.aiAllowed ? '' : '这个凭证设成了只有你本人能用'}>
          <input type="checkbox" checked={sel.includes(c.id)} disabled={!c.aiAllowed} onChange={() => toggle(c.id)} />
          <span className="grow"><b>{c.name}</b><span>{c.group} · {typeLabel(c.group, c.kind)}{!c.aiAllowed ? ' · 只有你能用' : ''}</span></span>
          <Tag tone={envTone(c.env)}>{c.env}</Tag>
        </label>
      ))}
      {g !== '全部' && (
        <label className="pick-check"><input type="checkbox" checked={auto.includes(g)} onChange={() => setAuto((x) => (x.includes(g) ? x.filter((y) => y !== g) : [...x, g]))} /><span className="grow"><b>以后新加的「{g}」凭证也自动给它</b></span></label>
      )}
    </Drawer>
  )
}
