// 应用 → 通知：要你知道的事发到哪（App 推送 + 外部渠道），按等级 / 项目分；少打扰（不重复、免打扰、追着响、推不到就改发）；
// 手机按场景的提醒方式；通知记录。后台 /api/notify（code/server/src/notifyhub.ts，说明见 docs/通知.md）。
import { useEffect, useMemo, useState } from 'react'
import { BellRing, Smartphone } from 'lucide-react'
import type { Notifier } from '../types'
import { useStore } from '../store'
import { api, call, liveEvents } from '../live'
import { Empty, PageHeader, Row, Section, Tag, Toggle } from '../components/ui'
import { AddOutSheet, NK } from './live4'
import { headNav, type PageProps } from './nav'

type Level = 'critical' | 'high' | 'normal' | 'low'
type SceneCfg = { sound: 'default' | 'loud' | 'silent'; vibrate: 'none' | 'short' | 'long'; banner: boolean; lock: 'show' | 'private' | 'hide' }
interface Cfg {
  ways: Record<Level, { app: boolean; channels: string[] }>
  repeatMin: number
  quiet: { on: boolean; from: string; to: string; pass: Level }
  alarm: { on: boolean; everyMin: number; max: number }
  fallback: { on: boolean; afterMin: number }
}
interface TypeRow { code: string; name: string; scene: string; level: Level | 'auto'; def: Level | 'auto'; desc: string; pending?: boolean }
interface Overview {
  cfg: Cfg
  types: TypeRow[]
  scenes: ({ code: string; name: string; types: string[] } & SceneCfg)[]
  devices: { id: string; name: string; platform: string; enabled: boolean; seen?: number; appVersion?: string }[]
  alarms: { id: number; title: string; n: number; ts: number }[]
  projects: { id: string; name: string }[]
}
interface NEvent {
  id: number; ts: number; type: string; typeName: string; level: Level; title: string; body?: string; status: 'sent' | 'partial' | 'failed' | 'skipped'; reason?: string; quiet?: boolean; recover?: boolean
  results: { way: string; name: string; ok?: boolean; error?: string }[]
}

const LV: { v: Level; name: string; desc: string }[] = [
  { v: 'critical', name: '严重', desc: '线上出大事：手机追着响到你点「我知道了」' },
  { v: 'high', name: '重要', desc: '等你决定、发布失败、员工出错' },
  { v: 'normal', name: '一般', desc: '预算快用完、收件箱有要你看的' },
  { v: 'low', name: '提示', desc: '员工的普通回复（员工提醒设成「全部」时）' },
]
const lvName = (l: string) => (l === 'auto' ? '跟随来源' : LV.find((x) => x.v === l)?.name ?? l)
const MINS = [0, 5, 10, 30, 60, 180]
const ago = (t?: number) => {
  if (!t) return '没连过'
  const m = (Date.now() - t) / 60_000
  return m < 2 ? '在线' : m < 60 ? `${Math.round(m)} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`
}

/** 拉一次通知设置，后台有变化（别的设备改了、新的记录）自动刷新 */
function useOverview() {
  const [o, setO] = useState<Overview | null>(null)
  useEffect(() => {
    const load = () => { api<Overview>('GET', '/api/notify').then(setO).catch(() => {}) }
    load()
    liveEvents.addEventListener('notify', load)
    return () => liveEvents.removeEventListener('notify', load)
  }, [])
  return [o, setO] as const
}

export function NotifyPage({ nav }: PageProps) {
  const [o, setO] = useOverview()
  const nts = useStore((s) => s.notifiers)
  const creds = useStore((s) => s.credentials)
  const [add, setAdd] = useState<Notifier['kind'] | null>(null)
  const [projOf, setProjOf] = useState<string | null>(null)
  const save = async (patch: Partial<Cfg> & { scenes?: Record<string, SceneCfg> }) => { const r = await call<Overview>('PUT', '/api/notify', patch); if (r) setO(r) }
  const setType = async (code: string, body: Record<string, unknown>, msg?: string) => { const r = await call<Overview>('PUT', `/api/notify/types/${encodeURIComponent(code)}`, body, msg); if (r) setO(r) }
  const typesAt = useMemo(() => (l: Level) => (o?.types ?? []).filter((t) => t.level === l).map((t) => t.name), [o])
  if (!o) return <div className="page"><PageHeader title="通知" {...headNav(nav)} /><div className="page-body"><p className="hint">在读…</p></div></div>
  const c = o.cfg
  const flip = (l: Level, id: 'app' | string) => {
    const w = c.ways[l]
    const next = id === 'app' ? { ...w, app: !w.app } : { ...w, channels: w.channels.includes(id) ? w.channels.filter((x) => x !== id) : [...w.channels, id] }
    void save({ ways: { ...c.ways, [l]: next } })
  }
  const pending = o.types.filter((t) => t.pending)
  return (
    <div className="page">
      <PageHeader title="通知" sub="要你知道的事发到哪：手机、邮件、群机器人；按等级和项目分，少打扰" {...headNav(nav)}
        right={<button className="btn ghost sm" onClick={() => nav.push({ page: 'notifyLog' })}>通知记录</button>} />
      <div className="page-body ntf">
        {o.alarms.length > 0 && (
          <div className="pad"><div className="ntf-alarm">
            <div className="ntf-alarm-head"><BellRing size={16} /><b>{`${o.alarms.length} 条严重提醒正在手机上追着响`}</b></div>
            {o.alarms.map((a) => (
              <div key={a.id} className="ntf-alarm-row">
                <span data-no-i18n="">{a.title}</span><small>{`已响 ${a.n} 次`}</small>
                <button className="btn sm" onClick={async () => { const r = await call<Overview>('POST', `/api/notify/alarms/${a.id}/stop`, undefined, '已停，手机上的那条也收掉了'); if (r) setO(r) }}>停</button>
              </div>
            ))}
          </div></div>
        )}

        {/* ① 发到哪：手机 + 外部渠道 */}
        <Section title="发到哪" right={<select className="ctl-select" value="" onChange={(e) => e.target.value && setAdd(e.target.value as Notifier['kind'])}><option value="">+ 加一个渠道</option>{Object.entries(NK).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select>}>
          <Row icon={<Smartphone size={18} />} title={`App 推送 · ${o.devices.length} 台手机`}
            sub={o.devices.length ? <span data-no-i18n="">{o.devices.map((d) => `${d.name}（${ago(d.seen)}）`).join('、')}</span> : '还没有手机：装上你打包的 App 并登录，就会出现在这里'} />
          {nts.map((n) => {
            const ps = n.projects ?? []
            return (
              <div key={n.id} className="lrow col ntf-ch">
                <div className="ntf-ch-top">
                  <span className="row-main">
                    <span className="row-title">{NK[n.kind].label} · <span data-no-i18n="">{n.name}</span> {n.lastError ? <Tag tone="danger">发不出去</Tag> : n.lastOk ? <Tag tone="ok">好的</Tag> : null}</span>
                    <span className="row-sub">{n.lastError ? <span data-no-i18n="">{n.lastError}</span> : <>{'接：'}<button type="button" className="linkish" onClick={() => setProjOf(projOf === n.id ? null : n.id)}>{ps.length ? ps.map((p) => o.projects.find((x) => x.id === p)?.name ?? p).join('、') : '全部项目'}</button></>}</span>
                  </span>
                  <span className="ntf-ch-acts">
                    <button className="btn ghost sm" onClick={() => call('POST', `/api/notifiers/${n.id}/test`, undefined, '已发一条测试')}>试一下</button>
                    <Toggle on={n.enabled} onChange={(v) => call('PUT', `/api/notifiers/${n.id}`, { enabled: v })} />
                  </span>
                </div>
                {projOf === n.id && (
                  <div className="ntf-proj">
                    <span className="sub">只接这些项目的提醒（不选 = 全部）</span>
                    <div className="chips">
                      {o.projects.map((p) => { const on = ps.includes(p.id); return <button key={p.id} type="button" className={'chip' + (on ? ' on' : '')} onClick={() => call('PUT', `/api/notifiers/${n.id}`, { projects: on ? ps.filter((x) => x !== p.id) : [...ps, p.id] })}><span data-no-i18n="">{p.name}</span></button> })}
                      {o.projects.length === 0 && <span className="sub">还没有项目</span>}
                    </div>
                    <div className="ntf-proj-foot"><button className="btn ghost sm ntf-del" onClick={() => { if (confirm(`去掉「${n.name}」？`)) call('DELETE', `/api/notifiers/${n.id}`, undefined, '已去掉') }}>去掉这个渠道</button></div>
                  </div>
                )}
              </div>
            )
          })}
          {nts.length === 0 && <Empty>还没有外部渠道：不开 App 也想收到，就加一个 Telegram、企业微信、钉钉、飞书、邮件或 Webhook</Empty>}
        </Section>

        {/* ② 每个等级发到哪 */}
        <Section title="每个等级发到哪">
          {LV.map((l) => {
            const w = c.ways[l.v]
            const ts = typesAt(l.v)
            return (
              <div key={l.v} className="lrow col ntf-lv">
                <div className="ntf-lv-head">
                  <span className={`ntf-dot lv-${l.v}`} /><b>{l.name}</b>
                  <span className="sub ntf-lv-desc">{ts.length ? ts.join('、') : l.desc}</span>
                  <button className="btn ghost sm" onClick={() => call('POST', '/api/notify/test', { level: l.v }, `已发一条「${l.name}」测试，看手机和渠道收没收到`)}>测试</button>
                </div>
                <div className="chips">
                  <button type="button" className={'chip' + (w.app ? ' on' : '')} onClick={() => flip(l.v, 'app')}>App 推送</button>
                  {nts.map((n) => <button key={n.id} type="button" className={'chip' + (w.channels.includes(n.id) ? ' on' : '')} onClick={() => flip(l.v, n.id)}><span data-no-i18n="">{n.name}</span></button>)}
                </div>
                {!w.app && !w.channels.length && <span className="sub ntf-warn">{l.v === 'critical' ? '哪都不发：严重的只会在手机没收到时改发到渠道' : '哪都不发，只记在通知记录里'}</span>}
              </div>
            )
          })}
        </Section>

        {/* ③ 消息类型 → 等级 */}
        <Section title="每种消息的等级" right={pending.length ? <Tag tone="warn">{`${pending.length} 种待确认`}</Tag> : undefined}>
          {o.types.map((t) => (
            <div key={t.code} className="lrow ntf-type">
              <span className="row-main">
                <span className="row-title"><span data-no-i18n={t.pending ? '' : undefined}>{t.name}</span> {t.pending && <Tag tone="warn">新的 · 待确认</Tag>}</span>
                {(t.desc || t.pending) && <span className="row-sub">{t.pending ? `第一次出现时自动加的（${t.code}）：确认一下等级` : t.desc}</span>}
              </span>
              <select className="ctl-select" value={t.level} onChange={(e) => setType(t.code, { level: e.target.value })}>
                {LV.map((l) => <option key={l.v} value={l.v}>{l.name}</option>)}
                {(t.def === 'auto' || t.level === 'auto') && <option value="auto">跟随来源</option>}
              </select>
              {t.pending ? <button className="btn ghost sm" onClick={() => setType(t.code, { confirm: true }, '已确认')}>确认</button>
                : t.level !== t.def && t.def !== 'auto' ? <button className="btn ghost sm" title={`默认：${lvName(t.def)}`} onClick={() => setType(t.code, { reset: true })}>恢复默认</button> : null}
            </div>
          ))}
        </Section>

        {/* ④ 少打扰 */}
        <Section title="少打扰">
          <div className="lrow">
            <span className="row-main"><span className="row-title">同一件事不重复</span><span className="row-sub">同一个问题、同一次发布失败，这段时间里只提醒一次；恢复后再出现马上提醒</span></span>
            <select className="ctl-select" value={c.repeatMin} onChange={(e) => save({ repeatMin: Number(e.target.value) })}>{MINS.map((m) => <option key={m} value={m}>{m ? `${m} 分钟` : '每次都发'}</option>)}</select>
          </div>
          <div className="lrow col">
            <div className="ntf-line">
              <span className="row-main"><span className="row-title">免打扰时段</span><span className="row-sub">时段里只有够等级的才发到外部渠道；App 照推，但不响</span></span>
              <Toggle on={c.quiet.on} onChange={(v) => save({ quiet: { ...c.quiet, on: v } })} />
            </div>
            {c.quiet.on && (
              <div className="ntf-inline">
                <input type="time" value={c.quiet.from} onChange={(e) => save({ quiet: { ...c.quiet, from: e.target.value } })} />
                <span className="sub">到</span>
                <input type="time" value={c.quiet.to} onChange={(e) => save({ quiet: { ...c.quiet, to: e.target.value } })} />
                <span className="sub">照常发：</span>
                <select className="ctl-select" value={c.quiet.pass} onChange={(e) => save({ quiet: { ...c.quiet, pass: e.target.value as Level } })}>
                  <option value="critical">只有严重</option><option value="high">重要及以上</option><option value="normal">一般及以上</option>
                </select>
              </div>
            )}
          </div>
          <div className="lrow col">
            <div className="ntf-line">
              <span className="row-main"><span className="row-title">严重的追着响</span><span className="row-sub">没人点「我知道了」、问题也没恢复，就隔一会儿再推一次（闹钟铃声）</span></span>
              <Toggle on={c.alarm.on} onChange={(v) => save({ alarm: { ...c.alarm, on: v } })} />
            </div>
            {c.alarm.on && (
              <div className="ntf-inline">
                <span className="sub">每隔</span>
                <select className="ctl-select" value={c.alarm.everyMin} onChange={(e) => save({ alarm: { ...c.alarm, everyMin: Number(e.target.value) } })}>{[2, 5, 10, 15, 30].map((m) => <option key={m} value={m}>{`${m} 分钟`}</option>)}</select>
                <span className="sub">最多</span>
                <select className="ctl-select" value={c.alarm.max} onChange={(e) => save({ alarm: { ...c.alarm, max: Number(e.target.value) } })}>{[3, 6, 10, 20].map((m) => <option key={m} value={m}>{`${m} 次`}</option>)}</select>
              </div>
            )}
          </div>
          <div className="lrow col">
            <div className="ntf-line">
              <span className="row-main"><span className="row-title">手机没收到就改发</span><span className="row-sub">严重的和等你决定的，推到手机一段时间没被收到（或者没装 App），改发到所有外部渠道</span></span>
              <Toggle on={c.fallback.on} onChange={(v) => save({ fallback: { ...c.fallback, on: v } })} />
            </div>
            {c.fallback.on && (
              <div className="ntf-inline">
                <span className="sub">等</span>
                <select className="ctl-select" value={c.fallback.afterMin} onChange={(e) => save({ fallback: { ...c.fallback, afterMin: Number(e.target.value) } })}>{[1, 3, 5, 10, 30].map((m) => <option key={m} value={m}>{`${m} 分钟`}</option>)}</select>
                <span className="sub">还没收到就改发</span>
              </div>
            )}
          </div>
        </Section>

        {/* ⑤ 手机按场景的提醒方式 */}
        <Section title="手机上怎么提醒" right={<span className="sub">所有手机照这个</span>}>
          {o.scenes.map((sc) => {
            const set = (p: Partial<SceneCfg>) => save({ scenes: { [sc.code]: { sound: sc.sound, vibrate: sc.vibrate, banner: sc.banner, lock: sc.lock, ...p } } })
            return (
              <div key={sc.code} className="lrow col ntf-scene">
                <span className="row-main"><span className="row-title">{sc.name}</span>{sc.types.length > 0 && <span className="row-sub">{sc.types.join('、')}</span>}</span>
                <div className="ntf-inline">
                  <select className="ctl-select" value={sc.sound} onChange={(e) => set({ sound: e.target.value as SceneCfg['sound'] })} aria-label="声音"><option value="default">默认提示音</option><option value="loud">响亮（闹钟铃声）</option><option value="silent">静音</option></select>
                  <select className="ctl-select" value={sc.vibrate} onChange={(e) => set({ vibrate: e.target.value as SceneCfg['vibrate'] })} aria-label="震动"><option value="none">不震</option><option value="short">短震</option><option value="long">长震</option></select>
                  <select className="ctl-select" value={sc.banner ? '1' : '0'} onChange={(e) => set({ banner: e.target.value === '1' })} aria-label="横幅"><option value="1">弹横幅</option><option value="0">不弹</option></select>
                  <select className="ctl-select" value={sc.lock} onChange={(e) => set({ lock: e.target.value as SceneCfg['lock'] })} aria-label="锁屏"><option value="show">锁屏显示内容</option><option value="private">锁屏只说有通知</option><option value="hide">锁屏不显示</option></select>
                </div>
              </div>
            )
          })}
          <p className="hint">「严重」的不受这里影响，一律用闹钟铃声追着响；手机自己的免打扰照旧。要 App 支持按场景（自己打包的新版本）。</p>
        </Section>
      </div>
      {add && <AddOutSheet kind={add} creds={creds.filter((x) => x.group === (add === 'sms' ? '短信' : '消息渠道'))} onClose={() => setAdd(null)} />}
    </div>
  )
}

const ST: Record<NEvent['status'], { label: string; tone: 'ok' | 'warn' | 'danger' | 'mute' }> = {
  sent: { label: '发了', tone: 'ok' }, partial: { label: '部分没发出去', tone: 'warn' }, failed: { label: '没发出去', tone: 'danger' }, skipped: { label: '没发', tone: 'mute' },
}
const REASON: Record<string, string> = { repeat: '同一件事刚发过', not_notified: '恢复了，但之前没提醒过', no_way: '这个等级没勾任何地方', silent: '只记一笔' }

/** 通知记录：每次提醒发没发、为什么没发、每个渠道的结果 */
export function NotifyLogPage({ nav }: PageProps) {
  const [st, setSt] = useState('')
  const [q, setQ] = useState('')
  const [list, setList] = useState<NEvent[] | null>(null)
  const [more, setMore] = useState(true)
  const [open, setOpen] = useState<number | null>(null)
  const load = (before?: number) => {
    const qs = new URLSearchParams({ limit: '60', ...(st ? { status: st } : {}), ...(q.trim() ? { q: q.trim() } : {}), ...(before ? { before: String(before) } : {}) })
    api<NEvent[]>('GET', `/api/notify/events?${qs}`).then((r) => { setList((cur) => (before ? [...(cur ?? []), ...r] : r)); setMore(r.length === 60) }).catch(() => setList([]))
  }
  useEffect(() => { const t = setTimeout(() => load(), q ? 300 : 0); return () => clearTimeout(t) }, [st, q]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const on = (e: Event) => {
      const ev = (e as CustomEvent).detail.item as NEvent
      setList((cur) => {
        if (!cur) return cur
        const i = cur.findIndex((x) => x.id === ev.id)
        if (i >= 0) return cur.map((x, j) => (j === i ? ev : x))
        return (!st || ev.status === st) && !q ? [ev, ...cur] : cur
      })
    }
    liveEvents.addEventListener('notifyEvent', on)
    return () => liveEvents.removeEventListener('notifyEvent', on)
  }, [st, q])
  const when = (t: number) => new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  return (
    <div className="page">
      <PageHeader title="通知记录" sub="每次提醒发没发、为什么没发、每个渠道的结果（留 90 天）" {...headNav(nav)} />
      <div className="page-body ntf">
        <div className="pad ntf-filter">
          <div className="chips">
            {[['', '全部'], ['sent', '发了'], ['partial', '部分没发出去'], ['failed', '没发出去'], ['skipped', '没发']].map(([v, l]) => <button key={v} type="button" className={'chip' + (st === v ? ' on' : '')} onClick={() => setSt(v)}>{l}</button>)}
          </div>
          <input className="ntf-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜标题、内容" />
        </div>
        <Section>
          {list === null && <p className="hint">在读…</p>}
          {list?.length === 0 && <Empty>{st || q ? '没有符合的' : '还没有通知'}</Empty>}
          {list?.map((e) => (
            <button key={e.id} type="button" className="lrow col clickable ntf-ev" onClick={() => setOpen(open === e.id ? null : e.id)}>
              <span className="ntf-ev-top">
                <span className={`ntf-dot lv-${e.level}`} title={lvName(e.level)} />
                <b data-no-i18n="">{e.title}</b>
                <Tag tone={ST[e.status].tone}>{ST[e.status].label}</Tag>
              </span>
              <span className="row-sub">
                {`${when(e.ts)} · `}<span data-no-i18n={e.typeName === e.type ? '' : undefined}>{e.typeName}</span>{` · ${lvName(e.level)}`}
                {e.recover ? ' · 恢复' : ''}{e.quiet ? ' · 免打扰（静音）' : ''}
                {e.status === 'skipped' && e.reason ? <>{' · '}<span data-no-i18n={REASON[e.reason] ? undefined : ''}>{REASON[e.reason] ?? e.reason}</span></> : null}
              </span>
              {open === e.id && (
                <span className="ntf-ev-more">
                  {e.body && <span className="ntf-ev-body" data-no-i18n="">{e.body}</span>}
                  {e.results.map((r, i) => (
                    <span key={i} className="ntf-res">
                      <span data-no-i18n="">{r.name}</span>
                      {r.ok === undefined ? <Tag>{r.way === 'app' ? '已推' : '在发'}</Tag> : r.ok ? <Tag tone="ok">成功</Tag> : <><Tag tone="danger">失败</Tag><small data-no-i18n="">{r.error}</small></>}
                    </span>
                  ))}
                  {!e.results.length && <span className="sub">没发到任何地方</span>}
                </span>
              )}
            </button>
          ))}
        </Section>
        {list && list.length > 0 && more && <div className="pad"><button className="btn ghost" onClick={() => load(list[list.length - 1].id)}>再往前看</button></div>}
      </div>
    </div>
  )
}
