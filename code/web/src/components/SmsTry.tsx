// 短信凭证页：签名 / 模板现在什么状态（不花钱），试发一条到自己手机，一键加成「严重的发短信给我」的提醒渠道
import { useEffect, useState } from 'react'
import type { Credential } from '../types'
import { call } from '../live'
import { Empty, Field, Row, Section, Tag } from './ui'
import { AddOutSheet } from '../pages/live4'

export interface SmsTpl { code: string; name?: string; content?: string; vars: string[]; ok?: boolean; status?: string }
export interface SmsCheck { ok: boolean; msg: string; sign?: { name: string; ok?: boolean; status: string }; templates: SmsTpl[]; sandbox?: boolean }

const sample = (v: string, i: number) => (/code|验证|num/i.test(v) || /^\d+$/.test(v) ? String(1234 + i) : 'Opero')

export function SmsTry({ cred }: { cred: Credential }) {
  const aws = cred.kind === 'AWS 短信'
  const [st, setSt] = useState<SmsCheck | null | 'err'>(null)
  const [to, setTo] = useState('')
  const [tpl, setTpl] = useState('')
  const [vals, setVals] = useState<Record<string, string>>({})
  const [text, setText] = useState('Opero 测试短信：收到说明能发')
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState('')
  const [add, setAdd] = useState(false)
  const load = () => { setSt(null); void call<SmsCheck>('GET', `/api/credentials/${cred.id}/sms`).then((r) => { setSt(r ?? 'err'); const t = r?.templates.find((x) => x.ok) ?? r?.templates[0]; if (t) pick(t) }) }
  const pick = (t: SmsTpl) => { setTpl(t.code); setVals(Object.fromEntries(t.vars.map((v, i) => [v, sample(v, i)]))) }
  useEffect(load, [cred.id, cred.meta?.templates, cred.meta?.sign])
  const cur = st && st !== 'err' ? st.templates.find((t) => t.code === tpl) : undefined
  const send = async () => {
    setBusy(true); setRes('')
    const params = cred.kind === '腾讯云短信' ? Object.keys(vals).sort((a, b) => Number(a) - Number(b)).map((k) => vals[k]) : vals
    const r = await call<{ msg: string }>('POST', `/api/credentials/${cred.id}/sms`, aws ? { to, text } : { to, template: tpl, params })
    setBusy(false)
    if (r) setRes(r.msg)
  }
  const preview = cur?.content ? cur.content.replace(/\$\{(\w+)\}|\{(\d+)\}/g, (_m, a, b) => vals[a ?? b] ?? _m) : ''
  return (
    <>
      <Section title="签名和模板" right={<button className="btn ghost sm" onClick={load}>刷新</button>}>
        {st === null && <Empty>在查…</Empty>}
        {st === 'err' && <Empty>查不到：看上面「测试连接」的提示</Empty>}
        {st && st !== 'err' && (
          <>
            {st.sign && <Row title={`签名「${st.sign.name}」`} right={<Tag tone={st.sign.ok ? 'ok' : st.sign.ok === false ? 'danger' : 'mute'}>{st.sign.status}</Tag>} />}
            {aws && <Row title={st.sandbox ? '在短信沙盒里' : '已移出沙盒'} sub={st.sandbox ? '只能发给 SNS 里验证过的号码；要发给任何号码，去 AWS 控制台 SNS → Text messaging 申请移出沙盒' : '能发给任何号码'} right={<Tag tone={st.sandbox ? 'warn' : 'ok'}>{st.sandbox ? '沙盒' : '正式'}</Tag>} />}
            {st.templates.map((t) => <Row key={t.code} title={<><span className="mono" data-no-i18n="">{t.code}</span>{t.name ? ` · ${t.name}` : ''}</>} sub={t.content ? <span data-no-i18n="">{t.content}</span> : undefined} right={<Tag tone={t.ok ? 'ok' : t.ok === false ? 'danger' : 'mute'}>{t.status ?? ''}</Tag>} />)}
            {!aws && !st.templates.length && <Empty>还没填模板 CODE：在上面「模板」里填审核通过的模板，几个用逗号隔开</Empty>}
          </>
        )}
      </Section>
      <Section title="试发一条">
        <div className="pad form">
          <Field label="发给谁" hint="国内手机号直接写 11 位；国外的写 +国家码。会真的发出去、按条收费"><input value={to} onChange={(e) => setTo(e.target.value)} placeholder="13800138000" inputMode="tel" /></Field>
          {aws
            ? <Field label="内容"><input value={text} onChange={(e) => setText(e.target.value)} /></Field>
            : st && st !== 'err' && st.templates.length > 0 && (
              <>
                <Field label="模板">
                  <select value={tpl} onChange={(e) => { const t = st.templates.find((x) => x.code === e.target.value); if (t) pick(t) }}>
                    {st.templates.map((t) => <option key={t.code} value={t.code}>{t.code}{t.name ? ` · ${t.name}` : ''}{t.ok === false ? '（没通过）' : t.ok === undefined ? '（审核中）' : ''}</option>)}
                  </select>
                </Field>
                {Object.keys(vals).map((k) => <Field key={k} label={`变量 ${k}`}><input value={vals[k]} onChange={(e) => setVals({ ...vals, [k]: e.target.value })} /></Field>)}
                {preview && <p className="hint">{`收到的会是：【${String(cred.meta?.sign ?? '')}】${preview}`}</p>}
              </>
            )}
          <div className="row-actions start">
            <button className="btn primary" disabled={busy || !to.trim() || (!aws && !tpl)} onClick={send}>{busy ? '在发…' : '试发一条'}</button>
          </div>
          {res && <p className="hint">{res}</p>}
        </div>
      </Section>
      <Section title="用它提醒你">
        <Row title="严重的事发短信给你" sub="加成提醒渠道：生产挂了这类「严重」的提醒发到你手机；每条要钱，默认只接严重" right={<button className="btn default sm" onClick={() => setAdd(true)}>加成提醒渠道</button>} />
      </Section>
      {add && <AddOutSheet kind="sms" creds={[cred]} onClose={() => setAdd(false)} />}
    </>
  )
}
