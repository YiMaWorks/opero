// 「服务器和 Agent」里的调试机（docs/调试机.md 4.4）：在不在线、两个开关（只读：只能在 Mac 上开）、设备谁在用谁在排队；
// 主人能让在用的停下、插队、移出；排队的数字在这里改
import { useEffect, useState } from 'react'
import { call } from '../live'
import { Empty, Row, Section, Sheet, StatusDot, Tag } from './ui'

interface Dev { id: string; kind: string; name: string; w?: number; h?: number; os?: string; state?: string }
interface Mach { id: string; name: string; online: boolean; seen: number; allow: { control: boolean; build: boolean }; ownerBusy: boolean; devices: Dev[]; version?: string }
interface Who { emp: string; name: string; task: string; since: number; lastAct?: number }
interface QRow { machine: string; device: string; users: Who[]; waiting: Who[]; offer?: { emp: string; until: number } }
interface Data { machines: Mach[]; queue: QRow[]; cfg: { idleMin: number; claimMin: number; chromeMax: number } }

const used = (t: number) => { const m = Math.round((Date.now() - t) / 60_000); return m < 1 ? '刚开始' : m < 60 ? `${m} 分钟` : `${Math.round(m / 60)} 小时` }
const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60_000); return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前` }
const KIND: Record<string, string> = { android: '安卓手机', 'android-emulator': '安卓模拟器', chrome: 'Chrome', safari: 'Safari', ios: 'iPhone', 'ios-simulator': 'iOS 模拟器' }

export function DebugMachinesSection() {
  const [d, setD] = useState<Data | null>(null)
  const [watch, setWatch] = useState<{ m: Mach; dv: Dev } | null>(null)
  const load = () => { void call<Data>('GET', '/api/debug').then((r) => r && setD(r)) }
  useEffect(() => { load(); const t = setInterval(load, 8000); return () => clearInterval(t) }, [])
  if (!d) return null
  const act = async (m: string, a: 'front' | 'remove' | 'stop', device: string, emp: string) => { const r = await call<{ result: string }>('POST', `/api/debug/machines/${m}/queue/${a}`, { device, emp }); if (r) load() }
  const cfg = async (p: Partial<Data['cfg']>) => { const r = await call<Data['cfg']>('PUT', '/api/debug/config', p, '已保存'); if (r) setD({ ...d, cfg: r }) }
  return (
    <Section title={`调试机 · ${d.machines.length}`} right={<span className="sub">你的 Mac 装上 Opero 桌面端，员工用它的手机、模拟器、浏览器</span>}>
      {!d.machines.length && <Empty>还没有：在 Mac 上装 Opero 桌面端、登录，再在桌面端打开「允许员工控制」就出现在这里</Empty>}
      {d.machines.map((m) => (
        <div key={m.id} className="dbgm">
          <Row icon={<span className="ws-icon">💻</span>}
            title={<><StatusDot tone={m.online ? 'ok' : 'mute'} /> <span data-no-i18n="">{m.name}</span>{' '}<Tag tone={m.allow.control ? 'ok' : 'mute'}>{m.allow.control ? '允许控制' : '没开控制'}</Tag>{' '}<Tag tone={m.allow.build ? 'ok' : 'mute'}>{m.allow.build ? '允许编译' : '没开编译'}</Tag>{m.ownerBusy && <> <Tag tone="warn">你在用</Tag></>}</>}
            sub={m.online ? `在线 · ${m.devices.length} 台设备${m.version ? ` · 桌面端 ${m.version}` : ''}` : `不在线 · 上次在线 ${ago(m.seen)}`} />
          {m.online && m.devices.map((dv) => {
            const q = d.queue.find((x) => x.machine === m.id && x.device === dv.id)
            return (
              <div key={dv.id} className="dbgm-dev">
                <div className="dbgm-line"><b data-no-i18n="">{dv.name}</b><span className="sub">{[KIND[dv.kind] ?? dv.kind, dv.w && dv.h ? `${dv.w}×${dv.h}` : '', dv.os ? `安卓 ${dv.os}` : '', dv.state === 'off' ? '没开' : ''].filter(Boolean).join(' · ')}</span>
                  {!q?.users.length && <Tag tone="ok">空闲</Tag>}
                  {m.allow.control && dv.state !== 'off' && dv.kind !== 'serial' && <button className="btn ghost sm" onClick={() => setWatch({ m, dv })}>看画面</button>}</div>
                {q?.users.map((u) => (
                  <div key={u.emp} className="dbgm-who"><span><b>{u.name}</b>{` 在用 · ${u.task} · 已用 ${used(u.since)}`}</span><button className="btn ghost sm danger-text" onClick={() => act(m.id, 'stop', dv.id, u.emp)}>让它停下</button></div>
                ))}
                {q?.waiting.map((w, i) => (
                  <div key={w.emp} className="dbgm-who wait"><span>{`排队 ${i + 1}：`}<b>{w.name}</b>{` · ${w.task}`}</span>
                    <span className="row-actions">{i > 0 && <button className="btn ghost sm" onClick={() => act(m.id, 'front', dv.id, w.emp)}>插到最前</button>}<button className="btn ghost sm" onClick={() => act(m.id, 'remove', dv.id, w.emp)}>移出</button></span></div>
                ))}
              </div>
            )
          })}
        </div>
      ))}
      {d.machines.length > 0 && (
        <div className="dbgm-cfg">
          <span>员工</span>
          <select className="ctl-select" value={d.cfg.idleMin} onChange={(e) => cfg({ idleMin: Number(e.target.value) })}>{[3, 5, 10, 15, 30].map((x) => <option key={x} value={x}>{`${x} 分钟`}</option>)}</select>
          <span>没动作就让给排队的；轮到了</span>
          <select className="ctl-select" value={d.cfg.claimMin} onChange={(e) => cfg({ claimMin: Number(e.target.value) })}>{[1, 2, 5, 10].map((x) => <option key={x} value={x}>{`${x} 分钟`}</option>)}</select>
          <span>不来接给下一个；Chrome 最多同时</span>
          <select className="ctl-select" value={d.cfg.chromeMax} onChange={(e) => cfg({ chromeMax: Number(e.target.value) })}>{[1, 2, 3, 4, 5].map((x) => <option key={x} value={x}>{`${x} 个`}</option>)}</select>
        </div>
      )}
      {watch && <WatchSheet m={watch.m} dv={watch.dv} onClose={() => setWatch(null)} />}
      {d.machines.length > 0 && <p className="hint">「允许员工控制」「允许员工编译」只能在 Mac 上开关（远程开不了）。</p>}
    </Section>
  )
}

/** 看调试机上一台设备现在的画面：开着就每 2 秒截一张（主人看，不用员工拿着这台） */
function WatchSheet({ m, dv, onClose }: { m: Mach; dv: Dev; onClose: () => void }) {
  const [src, setSrc] = useState('')
  const [err, setErr] = useState('')
  useEffect(() => {
    let alive = true
    let url = ''
    const tick = async () => {
      try {
        const r = await fetch(`api/debug/machines/${encodeURIComponent(m.id)}/shot?device=${encodeURIComponent(dv.id)}`, { credentials: 'same-origin' })
        if (!r.ok) { const j = await r.json().catch(() => ({})); if (alive) setErr(String(j.message ?? `看不了（${r.status}）`)); return }
        const b = await r.blob()
        if (!alive) return
        if (url) URL.revokeObjectURL(url)
        url = URL.createObjectURL(b)
        setSrc(url); setErr('')
      } catch { if (alive) setErr('连不上调试机') }
    }
    void tick()
    const t = setInterval(tick, 2000)
    return () => { alive = false; clearInterval(t); if (url) URL.revokeObjectURL(url) }
  }, [m.id, dv.id])
  return (
    <Sheet title={`${m.name} · ${dv.name}`} onClose={onClose}>
      <div className="dbg-watch">
        {src ? <img src={src} alt={dv.name} /> : <span className="sub">{err || '在截…'}</span>}
        {src && err && <span className="dbg-watch-err">{err}</span>}
        <p className="hint">每 2 秒刷新一次；关掉这个窗口就不再截。</p>
      </div>
    </Sheet>
  )
}
