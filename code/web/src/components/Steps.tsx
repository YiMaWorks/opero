// 这一轮的每一步（像 KidLock 的过程记录）：用了什么工具、对什么、结果摘要、用时；点一步展开看输入和结果。
// 「在干活」那行的「第 N 步」打开（StepsSheet，跑着的时候每 2 秒刷新）；一轮的小结卡片上「N 步」展开（StepList，用卡片里存的）。
// 后台：runner.ts 的 stepStart / stepEnd，GET /api/sessions/:id/steps；小结卡片 data.steps
import { useEffect, useState } from 'react'
import { Sheet } from './ui'
import { api } from '../live'

export interface StepItem { n: number; label: string; input?: string; result?: string; err?: boolean; t0?: number; t1?: number; ms?: number }
const dur = (ms?: number) => (ms === undefined ? '' : ms < 1000 ? `${ms} 毫秒` : ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`)

export function StepList({ steps, running }: { steps: StepItem[]; running?: boolean }) {
  const [open, setOpen] = useState<number | null>(null)
  const [, tick] = useState(0)
  useEffect(() => { if (!running) return; const t = window.setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t) }, [running])
  if (!steps.length) return <p className="sub steps-empty">{running ? '还没开始用工具（在想或者在写）' : '这一轮没用工具'}</p>
  return (
    <ol className="steps">
      {steps.map((s) => {
        const ms = s.ms ?? (s.t1 && s.t0 ? s.t1 - s.t0 : undefined)
        const doing = running && !s.t1 && s.ms === undefined && s.result === undefined
        return (
          <li key={s.n} className={'step' + (s.err ? ' err' : '') + (doing ? ' doing' : '') + (open === s.n ? ' open' : '')}>
            <button type="button" className="step-head" onClick={() => setOpen(open === s.n ? null : s.n)}>
              <span className="step-n">{s.n}</span>
              <span className="step-label" data-no-i18n="">{s.label}</span>
              <span className="step-t">{doing ? `进行中 ${dur(Date.now() - (s.t0 ?? Date.now()))}` : s.err ? '出错了' : dur(ms)}</span>
            </button>
            {open === s.n && (
              <div className="step-body">
                {s.input && <><small>输入</small><pre data-no-i18n="">{s.input}</pre></>}
                <small>结果</small><pre data-no-i18n="">{s.result || (doing ? '还在跑…' : '（没有输出）')}</pre>
              </div>
            )}
          </li>
        )
      })}
    </ol>
  )
}

/** 「在干活」那行点「第 N 步」：这一轮到现在的每一步，跑着的时候每 2 秒刷新 */
export function StepsSheet({ sid, onClose }: { sid: string; onClose: () => void }) {
  const [d, setD] = useState<{ live: boolean; steps: StepItem[] } | null>(null)
  useEffect(() => {
    let off = false
    const load = () => api<{ live: boolean; steps: StepItem[] }>('GET', `/api/sessions/${sid}/steps`).then((x) => { if (!off) setD(x) }).catch(() => {})
    load()
    const t = window.setInterval(load, 2000)
    return () => { off = true; clearInterval(t) }
  }, [sid])
  return (
    <Sheet title={d?.live ? `这一轮做到第 ${d.steps.length} 步` : '这一轮的步骤'} onClose={onClose}>
      {!d ? <p className="sub">在读…</p> : <StepList steps={d.steps} running={d.live} />}
    </Sheet>
  )
}
