// 调试卡片（docs/调试机.md 4.4）：员工在调试机上调一台设备时，一次一张：一排截图 + 每步做了什么，崩溃 / 出错标红，点图放大；「停止调试」马上让它放掉设备
import { useState } from 'react'
import type { Card, CardAction, Message } from '../types'
import { ImageViewer } from './FileView'

interface Step { op: string; label: string; ok: boolean; err?: string; img?: string; at: number }

const dur = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒` }
const hhmmss = (t: number) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false })

export function DebugCard({ card, onAction }: { card: Card; onAction: (card: Card, a: CardAction) => void }) {
  const d = card.data
  const steps = (d.steps ?? []) as Step[]
  const [all, setAll] = useState(false)
  const [view, setView] = useState<string | null>(null)
  const shown = all ? steps : steps.slice(-8)
  const pics: Message[] = steps.filter((s) => s.img).map((s, i) => ({ id: `${card.id}-${i}-${s.at}`, from: String(d.emp ?? ''), kind: 'file', at: s.at, time: hhmmss(s.at), text: s.label, file: { name: `${s.label}.jpg`, size: '', ext: 'JPG', image: true, url: s.img! } } as unknown as Message))
  const crashes = Number(d.crashes ?? 0)
  const errors = Number(d.errors ?? 0)
  const open = card.state === 'open'
  return (
    <div className={'card dbg-card' + (crashes ? ' bad' : '')}>
      <div className="dbg-head">
        <span className="dbg-title"><b>{`调试 · ${String(d.deviceName ?? '')}`}</b>{d.task && <span className="dbg-task">{String(d.task)}</span>}</span>
        <span className="dbg-meta">{`${steps.length} 步 · ${dur(Number(d.last ?? 0) - Number(d.since ?? 0))}`}</span>
        {crashes > 0 && <span className="tag t-danger">{`闪退 / 崩溃 ${crashes} 次`}</span>}
        {!crashes && errors > 0 && <span className="tag t-warn">{`${errors} 步没做成`}</span>}
      </div>
      <div className="dbg-strip">
        {!all && steps.length > shown.length && <button type="button" className="dbg-more" onClick={() => setAll(true)}>{`前面还有 ${steps.length - shown.length} 步`}</button>}
        {shown.map((s, i) => {
          const no = steps.length - shown.length + i + 1
          const pid = pics.find((p) => p.file?.url === s.img)?.id
          return (
            <div key={`${s.at}-${i}`} className={'dbg-step' + (!s.ok || s.err ? ' err' : '')}>
              {s.img
                ? <button type="button" className="dbg-shot" onClick={() => pid && setView(pid)}><img src={s.img} alt={s.label} loading="lazy" /></button>
                : <span className="dbg-shot none">{s.op === 'logs' ? '日志' : s.op === 'install' ? '安装' : s.op === 'perf' ? '性能' : '·'}</span>}
              <span className="dbg-label"><em>{no}</em>{s.label}</span>
              {(s.err || !s.ok) && <span className="dbg-err" data-no-i18n="">{s.err ?? '没做成'}</span>}
            </div>
          )
        })}
      </div>
      {open && card.actions.length > 0 && (
        <div className="card-actions">
          {card.actions.map((a) => <button key={a.id} type="button" className="btn sm ghost link" onClick={() => onAction(card, a)}>{a.label}</button>)}
        </div>
      )}
      {!open && card.result && <div className="card-done">{String(card.result)}</div>}
      {view && <ImageViewer list={pics} start={view} onClose={() => setView(null)} onForward={() => setView(null)} />}
    </div>
  )
}
