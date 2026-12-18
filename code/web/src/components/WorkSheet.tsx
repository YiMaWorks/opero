// 员工的 work 设置：AI 执行器（换 = 开新 work + 自动交接）· 模型 · 思考方式 · 审核方式 · 用哪个 Claude 账号（选了就记住）
// WorkSettings 是设置本身：聊天「···」面板里直接摊开；WorkSheet 是从员工资料 / 聊天顶部点开的弹窗（同一套 + 上下文）。
import { useEffect, useState } from 'react'
import type { Employee } from '../types'
import { compactContext, newTopic, setWork, switchExecutor, switchWork, toast } from '../store'
import { call } from '../live'
import { LIVE } from '../mode'
import { ExecPicker, type ClaudeAccount } from './ExecutorSetup'
import { APPROVALS, EFFORTS, execKind, execName, modelsFor, type ExecName } from '../work'
import { Meter, Row, Segmented, Sheet, Toggle } from './ui'

/** 一行一项：左边名字、右边选；思考方式、审核方式下面一行小字说明当前这档是什么意思 */
export function WorkSettings({ emp, onSwitched }: { emp: Employee; onSwitched?: () => void }) {
  const models = modelsFor(emp.executor)
  const save = (p: Partial<Pick<Employee, 'model' | 'effort' | 'approval'>>) => { setWork(emp.id, p); toast('已记住，下次派活也用它') }
  const cur = execName(emp.executor)
  // 登录了好几个 Claude / Codex 账号时：这个员工用哪个
  const ak = execKind(cur)
  const multi = ak === 'claude' || ak === 'codex'
  const [accts, setAccts] = useState<ClaudeAccount[]>([])
  useEffect(() => { setAccts([]); if (LIVE && multi) void call<ClaudeAccount[]>('GET', `/api/ai/accounts?kind=${ak}`).then((r) => r && setAccts(r)) }, [emp.id, ak, multi])
  const field = ak === 'codex' ? 'codexAccount' : 'claudeAccount'
  const [acct, setAcct] = useState((ak === 'codex' ? emp.codexAccount : emp.claudeAccount) ?? '')
  useEffect(() => setAcct((ak === 'codex' ? emp.codexAccount : emp.claudeAccount) ?? ''), [emp.id, ak, emp.codexAccount, emp.claudeAccount])
  const pickAcct = async (id: string) => { setAcct(id); await call('PUT', `/api/employees/${emp.id}`, { [field]: id }, id ? '已指定，下一轮起用它' : '改回用默认账号') }
  const swap = (to: ExecName) => {
    if (to === cur) return
    if (!confirm(`把「${emp.name}」换成 ${to}？\n\n会开一段新的 work（新执行器、上下文清空），Opero 自动发一条交接：它负责什么、目录和项目在哪、上一段做到哪。它读完自己的文档接着干。现在在干活的话先等这一轮做完。`)) return
    switchExecutor(emp.id, to)
    onSwitched?.()
  }
  const effort = EFFORTS.find((x) => x.value === emp.effort)
  const approval = APPROVALS.find((x) => x.value === emp.approval)
  return (
    <div className="ws-form">
      <div className="ws-row">
        <span className="ws-k">执行器</span>
        <ExecPicker compact value={cur} onChange={swap} />
        <span className="ws-hint">换了会开新 work、自动交接（先在「应用 → AI 执行器」装好）</span>
      </div>
      <div className="ws-row">
        <span className="ws-k">模型</span>
        {models.length <= 3
          ? <Segmented value={emp.model} onChange={(v) => save({ model: v })} options={models.map((m) => ({ value: m, label: m }))} />
          : <select className="ctl-select" value={emp.model} onChange={(e) => save({ model: e.target.value })}>{models.map((m) => <option key={m} value={m}>{m}</option>)}</select>}
        {models.length === 1 && <span className="ws-hint">{emp.executor} 用它自己配置里的模型</span>}
      </div>
      {multi && accts.length > 1 && (
        <div className="ws-row">
          <span className="ws-k">账号</span>
          <select className="ctl-select" value={acct} onChange={(e) => pickAcct(e.target.value)}>
            <option value="">{`默认账号（${accts.find((a) => a.isDefault)?.name ?? ''}）`}</option>
            {accts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.sub ? '' : '（API Key）'}{a.limitedUntil > 0 ? '（用量到上限）' : ''}</option>)}
          </select>
          <span className="ws-hint">固定用选的这个；用量到上限会告诉你几点恢复，换不换由你来</span>
        </div>
      )}
      <div className="ws-row">
        <span className="ws-k">思考</span>
        <Segmented value={emp.effort} onChange={(v) => save({ effort: v })} options={EFFORTS.map((e) => ({ value: e.value, label: e.label }))} />
        {effort && <span className="ws-hint">{effort.desc}</span>}
      </div>
      <div className="ws-row">
        <span className="ws-k">审核</span>
        <Segmented value={emp.approval} onChange={(v) => save({ approval: v })} options={APPROVALS.map((a) => ({ value: a.value, label: a.short }))} />
        {approval && <span className="ws-hint">{approval.desc}</span>}
      </div>
      <div className="ws-row">
        <span className="ws-k">少确认</span>
        <Toggle on={!!emp.lessAsk} onChange={(v) => setLessAsk(emp, v)} label="少确认" />
        <span className="ws-hint">{LESS_HINT}</span>
      </div>
    </div>
  )
}

const LESS_HINT = '开了：开发 / 测试直接做；生产照样问，卡片上能点「2 小时内同类不再问」。删库、强推这类明显危险的每次都问'
const setLessAsk = (emp: Employee, on: boolean) => call('PUT', `/api/employees/${emp.id}`, { lessAsk: on }, on ? '已打开少确认' : '已关掉，放过的也收回了')
const left = (until: number) => { const m = Math.max(1, Math.round((until - Date.now()) / 60_000)); return m >= 60 ? `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ''}` : `${m} 分` }

/** 员工资料上的「少确认」：一行开关；开着时下面列出生产上放过的同类（剩多久、能收回） */
export function LessAskRows({ emp }: { emp: Employee }) {
  const [, tick] = useState(0)
  const grants = (emp.trust ?? []).filter((g) => g.until > Date.now())
  useEffect(() => { if (!grants.length) return; const t = setInterval(() => tick((n) => n + 1), 30_000); return () => clearInterval(t) }, [grants.length])
  return (
    <>
      <Row title="少确认" sub={LESS_HINT} right={<Toggle on={!!emp.lessAsk} onChange={(v) => setLessAsk(emp, v)} label="少确认" />} />
      {emp.lessAsk && grants.map((g) => (
        <Row key={g.key} title={g.label} sub={`不再问，还剩 ${left(g.until)}`}
          right={<button className="btn ghost sm" onClick={() => call('POST', `/api/employees/${emp.id}/trust/revoke`, { key: g.key }, '收回了，下次照样问你')}>收回</button>} />
      ))}
    </>
  )
}

export function WorkSheet({ emp, sid, onClose }: { emp: Employee; sid?: string; onClose: () => void }) {
  return (
    <Sheet title={`${emp.name} 的 work`} onClose={onClose}>
      <div className="work-sheet">
        <p className="sub">{emp.executor} · 跑在 {emp.host}{emp.workspace ? ` · 项目 ${emp.workspace}` : ''}</p>
        <WorkSettings emp={emp} onSwitched={onClose} />
        {sid && (
          <div className="ws-group">
            <Meter label="上下文" value={emp.contextUsed ?? 0} />
            <span className="field-hint">快满时会提醒你，换不换由你定：可以压缩、开新话题，或者换一个 work（旧的写好交接，新的读完接着干）。不换也能继续用，执行器自己会压缩。</span>
            <div className="row-actions">
              <button className="btn default sm" onClick={() => { compactContext(sid, emp.id); onClose() }}>压缩上下文</button>
              <button className="btn default sm" onClick={() => { newTopic(sid, emp.id); onClose() }}>新话题</button>
              <button className="btn primary sm" onClick={() => { switchWork(sid, emp.id, '你让换的'); onClose() }}>换一个 work</button>
            </div>
          </div>
        )}
      </div>
    </Sheet>
  )
}
