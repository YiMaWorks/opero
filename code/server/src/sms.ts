// 短信（凭证「短信」这一类）：阿里云短信、腾讯云短信、AWS（SNS）。
//   check：不花钱，查签名 / 模板审核过没有、模板内容和变量（凭证页「测试连接」）
//   send：真发（凭证页「试发一条」、员工的 sms 工具、提醒渠道「短信」）
// 国内（阿里云 / 腾讯云）只能按审核过的模板发，内容就是模板 + 变量；AWS 直接发文字。
import crypto from 'node:crypto'
import type { Credential } from './types.ts'

export const SMS_KINDS = ['阿里云短信', '腾讯云短信', 'AWS 短信'] as const
export type SmsKind = (typeof SMS_KINDS)[number]
export const isSms = (c?: Pick<Credential, 'group' | 'kind'>) => !!c && c.group === '短信' && (SMS_KINDS as readonly string[]).includes(c.kind)

export interface Tpl { code: string; name?: string; content?: string; vars: string[]; ok?: boolean; status?: string }
export interface CheckResult { ok: boolean; msg: string; sign?: { name: string; ok?: boolean; status: string }; templates: Tpl[]; sandbox?: boolean }

type Meta = Record<string, string>
const list = (s?: string) => String(s ?? '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
export const templatesOf = (c: Pick<Credential, 'meta'>) => list(c.meta?.templates)
/** 模板里的变量：阿里云 ${code}、腾讯云 {1} */
export const varsOf = (content = '') => [...new Set([...content.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]).concat([...content.matchAll(/\{(\d+)\}/g)].map((m) => m[1])))]

// ---------- 号码：国内手机号不带区号也认（1 开头 11 位），国外的带 +国家码 ----------
export function phones(raw: string | string[]): string[] {
  // 逗号 / 分号 / 换行隔开；一段里有空格：去掉空格像一个号码（138 0013 8000）就是一个，不像就按空格拆
  const pieces = Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(/[,，;；、\n]+/)
  const xs = pieces.flatMap((x) => { const t = x.replace(/[()-]/g, '').trim(); const joined = t.replace(/\s+/g, ''); return /^\+?\d{6,16}$/.test(joined) ? [joined] : t.split(/\s+/) }).filter(Boolean)
  for (const p of xs) if (!/^\+?\d{6,16}$/.test(p)) throw new Error(`号码不对：${p}（国内手机号直接写 11 位，国外的写 +国家码）`)
  return [...new Set(xs)]
}
const e164 = (p: string) => (p.startsWith('+') ? p : /^1[3-9]\d{9}$/.test(p) ? `+86${p}` : `+${p}`)
const aliPhone = (p: string) => { const x = e164(p); return x.startsWith('+86') ? x.slice(3) : x.slice(1) }

async function http(url: string, init: RequestInit = {}, ms = 15_000) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
  const text = await r.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* XML（AWS） */ }
  return { status: r.status, json, text }
}
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const hmac = (k: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', k).update(s).digest()

// ---------- 阿里云 dysmsapi 2017-05-25（RPC 签名 v1） ----------
const pct = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
async function ali(m: Meta, secret: string, action: string, params: Record<string, string>): Promise<any> {
  const p: Record<string, string> = {
    Format: 'JSON', Version: '2017-05-25', AccessKeyId: String(m.akId ?? '').trim(), SignatureMethod: 'HMAC-SHA1', SignatureVersion: '1.0', SignatureNonce: crypto.randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), Action: action, RegionId: 'cn-hangzhou', ...params,
  }
  const q = Object.keys(p).sort().map((k) => `${pct(k)}=${pct(p[k])}`).join('&')
  const sig = crypto.createHmac('sha1', `${secret}&`).update(`POST&%2F&${pct(q)}`).digest('base64')
  const r = await http('https://dysmsapi.aliyuncs.com/', { method: 'POST', body: `${q}&Signature=${pct(sig)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } })
  const j = r.json ?? {}
  if (r.status >= 400 || (j.Code && j.Code !== 'OK')) throw new Error(`阿里云：${j.Message ?? j.Code ?? r.status}${ALI_HINT[j.Code] ? `（${ALI_HINT[j.Code]}）` : ''}`)
  return j
}
const ALI_HINT: Record<string, string> = {
  'InvalidAccessKeyId.NotFound': 'AccessKey ID 不对', 'SignatureDoesNotMatch': 'AccessKey Secret 不对', 'Forbidden.RAM': '这个 RAM 用户没有短信权限：给它加 AliyunDysmsFullAccess',
  'isv.SMS_SIGNATURE_ILLEGAL': '签名不对：要填审核通过的签名名称，原样照抄', 'isv.SMS_TEMPLATE_ILLEGAL': '模板 CODE 不对，或者和签名不是同一个账号的', 'isv.MOBILE_NUMBER_ILLEGAL': '手机号格式不对',
  'isv.BUSINESS_LIMIT_CONTROL': '发太频繁被限流了（同一个号码每分钟 / 每小时有上限）', 'isv.AMOUNT_NOT_ENOUGH': '账户余额不够', 'isv.TEMPLATE_MISSING_PARAMETERS': '模板里的变量没给全', 'isv.INVALID_PARAMETERS': '参数不对（变量的值太长或者带了不允许的字）',
}
const ALI_ST: Record<string, [boolean | undefined, string]> = { '0': [undefined, '审核中'], '1': [true, '审核通过'], '2': [false, '没通过'], '10': [false, '取消审核'], AUDIT_STATE_INIT: [undefined, '审核中'], AUDIT_STATE_PASS: [true, '审核通过'], AUDIT_STATE_NOT_PASS: [false, '没通过'], AUDIT_STATE_CANCEL: [false, '取消审核'] }

// ---------- 腾讯云 sms 2021-01-11（TC3-HMAC-SHA256） ----------
async function tc(m: Meta, secret: string, action: string, body: unknown): Promise<any> {
  const host = 'sms.tencentcloudapi.com'
  const payload = JSON.stringify(body)
  const ts = Math.floor(Date.now() / 1000)
  const day = new Date(ts * 1000).toISOString().slice(0, 10)
  const req = `POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:${host}\n\ncontent-type;host\n${sha256(payload)}`
  const scope = `${day}/sms/tc3_request`
  const sts = `TC3-HMAC-SHA256\n${ts}\n${scope}\n${sha256(req)}`
  const key = hmac(hmac(hmac(`TC3${secret}`, day), 'sms'), 'tc3_request')
  const sig = crypto.createHmac('sha256', key).update(sts).digest('hex')
  const r = await http(`https://${host}/`, { method: 'POST', body: payload, headers: {
    'content-type': 'application/json; charset=utf-8', 'X-TC-Action': action, 'X-TC-Version': '2021-01-11', 'X-TC-Timestamp': String(ts), 'X-TC-Region': String(m.region || 'ap-guangzhou'),
    Authorization: `TC3-HMAC-SHA256 Credential=${String(m.akId ?? '').trim()}/${scope}, SignedHeaders=content-type;host, Signature=${sig}`,
  } })
  const e = r.json?.Response?.Error
  if (r.status >= 400 || e) throw new Error(`腾讯云：${e?.Message ?? r.status}${TC_HINT[e?.Code] ? `（${TC_HINT[e.Code]}）` : ''}`)
  return r.json.Response
}
const TC_HINT: Record<string, string> = {
  'AuthFailure.SecretIdNotFound': 'SecretId 不对', 'AuthFailure.SignatureFailure': 'SecretKey 不对', 'UnauthorizedOperation.RequestPermissionDeny': '这个子用户没有短信权限：给它加 QcloudSMSFullAccess',
  'FailedOperation.SignatureIncorrectOrUnapproved': '签名不对或还没审核通过', 'FailedOperation.TemplateIncorrectOrUnapproved': '模板 ID 不对或还没审核通过', 'UnauthorizedOperation.SmsSdkAppIdVerifyFail': 'SDKAppID 不对，或者不是这个账号的',
  'FailedOperation.InsufficientBalanceInSmsPackage': '短信套餐包用完了', 'LimitExceeded.PhoneNumberDailyLimit': '这个号码今天发到上限了', 'InvalidParameterValue.IncorrectPhoneNumber': '手机号格式不对',
}
const TC_SEND: Record<string, string> = { 'LimitExceeded.PhoneNumberThirtySecondLimit': '同一个号码 30 秒内只能发一条', 'LimitExceeded.PhoneNumberOneHourLimit': '这个号码这一小时发到上限了', 'LimitExceeded.PhoneNumberDailyLimit': '这个号码今天发到上限了', 'InvalidParameterValue.IncorrectPhoneNumber': '号码格式不对', 'FailedOperation.InsufficientBalanceInSmsPackage': '套餐包用完了', 'FailedOperation.TemplateIncorrectOrUnapproved': '模板不对或没审核通过', 'FailedOperation.SignatureIncorrectOrUnapproved': '签名不对或没审核通过' }

// ---------- AWS SNS（SigV4，Query API） ----------
async function aws(m: Meta, secret: string, params: Record<string, string>): Promise<string> {
  const region = String(m.region || 'us-east-1').trim()
  const host = `sns.${region}.amazonaws.com`
  const body = Object.entries({ ...params, Version: '2010-03-31' }).map(([k, v]) => `${pct(k)}=${pct(v)}`).join('&')
  const t = new Date().toISOString().replace(/[-:]|\.\d+/g, '')
  const day = t.slice(0, 8)
  const headers = `content-type:application/x-www-form-urlencoded; charset=utf-8\nhost:${host}\nx-amz-date:${t}\n`
  const signed = 'content-type;host;x-amz-date'
  const scope = `${day}/${region}/sns/aws4_request`
  const sts = `AWS4-HMAC-SHA256\n${t}\n${scope}\n${sha256(`POST\n/\n\n${headers}\n${signed}\n${sha256(body)}`)}`
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 'sns'), 'aws4_request')
  const sig = crypto.createHmac('sha256', key).update(sts).digest('hex')
  const r = await http(`https://${host}/`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', 'x-amz-date': t, authorization: `AWS4-HMAC-SHA256 Credential=${String(m.akId ?? '').trim()}/${scope}, SignedHeaders=${signed}, Signature=${sig}` } })
  if (r.status >= 400) {
    const code = r.text.match(/<Code>([^<]*)/)?.[1] ?? ''
    throw new Error(`AWS：${(r.text.match(/<Message>([^<]*)/)?.[1] ?? r.text).slice(0, 200)}${AWS_HINT[code] ? `（${AWS_HINT[code]}）` : ''}`)
  }
  return r.text
}
const AWS_HINT: Record<string, string> = { InvalidClientTokenId: 'Access key ID 不对', SignatureDoesNotMatch: 'Secret access key 不对', AuthorizationError: '这个 IAM 用户没有 SNS 权限：给它加 AmazonSNSFullAccess（或只给 sns:Publish）', InvalidParameter: '参数不对（号码要带 +国家码）' }

/** 不花钱：签名、模板审核过没有，模板内容和变量 */
export async function check(c: Pick<Credential, 'kind' | 'meta'>, secret: string): Promise<CheckResult> {
  const m = c.meta ?? {}
  if (!String(m.akId ?? '').trim()) return { ok: false, msg: '先填 AccessKey ID / SecretId', templates: [] }
  const codes = templatesOf(c)
  if (c.kind === '阿里云短信') {
    const sign = String(m.sign ?? '').trim()
    let s: CheckResult['sign']
    if (sign) {
      const r = await ali(m, secret, 'QuerySmsSign', { SignName: sign })
      const [ok, status] = ALI_ST[String(r.SignStatus)] ?? [undefined, String(r.SignStatus)]
      s = { name: sign, ok, status: status + (ok === false && r.Reason ? `：${r.Reason}` : '') }
    }
    const templates: Tpl[] = []
    for (const code of codes.slice(0, 10)) {
      try {
        const r = await ali(m, secret, 'QuerySmsTemplate', { TemplateCode: code })
        const [ok, status] = ALI_ST[String(r.TemplateStatus)] ?? [undefined, String(r.TemplateStatus)]
        templates.push({ code, name: r.TemplateName, content: r.TemplateContent, vars: varsOf(r.TemplateContent), ok, status: status + (ok === false && r.Reason ? `：${r.Reason}` : '') })
      } catch (e) { templates.push({ code, vars: [], ok: false, status: (e as Error).message }) }
    }
    return done(s, templates, sign ? '' : '没填签名：发不了，去控制台「签名管理」复制审核通过的签名名称')
  }
  if (c.kind === '腾讯云短信') {
    if (!String(m.appId ?? '').trim()) return { ok: false, msg: '先填 SDKAppID', templates: [] }
    const ids = codes.map(Number).filter((x) => Number.isInteger(x) && x > 0)
    const templates: Tpl[] = []
    // 先验 Key 和 SDKAppID（顺便看套餐包还剩多少）
    let left: number | undefined
    try {
      const pk = await tc(m, secret, 'SmsPackagesStatistics', { SmsSdkAppId: String(m.appId).trim(), Limit: 10, Offset: 0 })
      left = (pk.SmsPackagesStatisticsSet ?? []).reduce((n: number, x: any) => n + Math.max(0, Number(x.PackageAmount ?? 0) - Number(x.CurrentUsage ?? 0)), 0)
    } catch (e) { if (/不对|没有短信权限|AuthFailure|Unauthorized/i.test((e as Error).message)) throw e /* 只是查不到套餐包：不算失败 */ }
    if (ids.length) {
      const r = await tc(m, secret, 'DescribeSmsTemplateList', { TemplateIdSet: ids.slice(0, 10), International: 0 })
      for (const t of r.DescribeTemplateStatusSet ?? []) {
        const st = Number(t.StatusCode)
        templates.push({ code: String(t.TemplateId), name: t.TemplateName, content: t.TemplateContent, vars: varsOf(t.TemplateContent), ok: st === 0 ? true : st === -1 ? false : undefined, status: st === 0 ? '审核通过' : st === -1 ? `没通过${t.ReviewReply ? `：${t.ReviewReply}` : ''}` : '审核中' })
      }
      for (const id of ids) if (!templates.some((t) => t.code === String(id))) templates.push({ code: String(id), vars: [], ok: false, status: '这个账号里没有这个模板 ID' })
    }
    const sign = String(m.sign ?? '').trim()
    const r = done(sign ? { name: sign, status: '发的时候才验（腾讯云按签名 ID 查，名字查不了）' } : undefined, templates, sign ? '' : '没填签名：国内短信发不了，去控制台「签名管理」复制审核通过的签名内容')
    return left === undefined ? r : { ...r, msg: `${r.msg}；套餐包还剩 ${left} 条` }
  }
  if (c.kind === 'AWS 短信') {
    const x = await aws(m, secret, { Action: 'GetSMSSandboxAccountStatus' })
    const sandbox = /<IsInSandbox>true</.test(x)
    return { ok: true, sandbox, templates: [], msg: `能用（${m.region || 'us-east-1'}）。${sandbox ? '这个账号还在短信沙盒里：只能发给 SNS 里验证过的号码；要发给任何号码，去 SNS → Text messaging 申请移出沙盒' : '已经移出沙盒，能发给任何号码'}` }
  }
  return { ok: false, msg: `不认识的短信类型：${c.kind}`, templates: [] }

  function done(sign: CheckResult['sign'], templates: Tpl[], warn: string): CheckResult {
    const bad = templates.filter((t) => t.ok === false)
    const ok = !warn && sign?.ok !== false && !bad.length
    const parts = [
      sign && `签名「${sign.name}」${sign.status}`,
      templates.length ? `模板 ${templates.filter((t) => t.ok).length}/${templates.length} 个能用` : '没填模板 CODE：发不了，把要用的模板填上',
      warn,
    ].filter(Boolean)
    return { ok, sign, templates, msg: (ok ? '能用：' : '') + parts.join('；') }
  }
}

/** 变量给少了就补个看得出是测试的值（试发用）：名字像验证码的给数字 */
export function sampleParams(vars: string[]): Record<string, string> {
  return Object.fromEntries(vars.map((v, i) => [v, /code|验证|num|\d/i.test(v) || /^\d+$/.test(v) ? String(1234 + i) : 'Opero']))
}

export interface SendInput { to: string | string[]; template?: string; params?: Record<string, string> | string[]; text?: string }
export interface SendResult { ok: boolean; msg: string; sent: string[]; failed: { to: string; error: string }[] }

/** 真发：国内按模板（template + params），AWS 发 text */
export async function send(c: Pick<Credential, 'kind' | 'meta'>, secret: string, a: SendInput): Promise<SendResult> {
  const m = c.meta ?? {}
  const to = phones(a.to)
  if (!to.length) throw new Error('发给谁：手机号')
  if (to.length > 20) throw new Error('一次最多发 20 个号码')
  const sent: string[] = []
  const failed: SendResult['failed'] = []
  if (c.kind === 'AWS 短信') {
    const text = String(a.text ?? '').trim()
    if (!text) throw new Error('AWS 发的是文字：给 text')
    for (const p of to) {
      try {
        await aws(m, secret, {
          Action: 'Publish', PhoneNumber: e164(p), Message: text.slice(0, 1400),
          'MessageAttributes.entry.1.Name': 'AWS.SNS.SMS.SMSType', 'MessageAttributes.entry.1.Value.DataType': 'String', 'MessageAttributes.entry.1.Value.StringValue': 'Transactional',
          ...(m.sender ? { 'MessageAttributes.entry.2.Name': 'AWS.SNS.SMS.SenderID', 'MessageAttributes.entry.2.Value.DataType': 'String', 'MessageAttributes.entry.2.Value.StringValue': String(m.sender) } : {}),
        })
        sent.push(p)
      } catch (e) { failed.push({ to: p, error: (e as Error).message }) }
    }
    return result()
  }
  const code = String(a.template ?? '').trim() || templatesOf(c)[0]
  if (!code) throw new Error('用哪个模板：template（模板 CODE / ID）')
  const sign = String(m.sign ?? '').trim()
  if (!sign) throw new Error('凭证里没填签名')
  if (c.kind === '阿里云短信') {
    const params = Array.isArray(a.params) ? {} : (a.params ?? {})
    // 阿里云一次能发多个号码（逗号隔开），一起成功或一起失败
    try {
      await ali(m, secret, 'SendSms', { PhoneNumbers: to.map(aliPhone).join(','), SignName: sign, TemplateCode: code, ...(Object.keys(params).length ? { TemplateParam: JSON.stringify(params) } : {}) })
      sent.push(...to)
    } catch (e) { for (const p of to) failed.push({ to: p, error: (e as Error).message }) }
    return result()
  }
  if (c.kind === '腾讯云短信') {
    const vals = Array.isArray(a.params) ? a.params.map(String) : Object.entries(a.params ?? {}).sort(([x], [y]) => Number(x) - Number(y)).map(([, v]) => String(v))
    const r = await tc(m, secret, 'SendSms', { PhoneNumberSet: to.map(e164), SmsSdkAppId: String(m.appId ?? '').trim(), SignName: sign, TemplateId: code, TemplateParamSet: vals })
    for (const s of r.SendStatusSet ?? []) {
      const p = to.find((x) => e164(x) === s.PhoneNumber) ?? s.PhoneNumber
      if (s.Code === 'Ok') sent.push(p)
      else failed.push({ to: p, error: `${s.Message ?? s.Code}${TC_SEND[s.Code] ? `（${TC_SEND[s.Code]}）` : ''}` })
    }
    return result()
  }
  throw new Error(`不认识的短信类型：${c.kind}`)

  function result(): SendResult {
    return { ok: !failed.length, sent, failed, msg: failed.length ? `${sent.length ? `发出 ${sent.length} 条；` : ''}没发出去：${failed.map((f) => `${f.to} ${f.error}`).join('；')}` : `发出 ${sent.length} 条` }
  }
}

/** 提醒渠道用：把一条提醒塞进模板（国内）或直接发文字（AWS）。vars = 建渠道时从模板里读出来的变量：第一个放标题，名字像等级的放等级 */
export function alertInput(kind: string, vars: string[], m: { title: string; level: string; body?: string }, levelText: string): Pick<SendInput, 'params' | 'text'> {
  const clean = (s: string, n: number) => s.replace(/https?:\/\/\S+/g, '').replace(/[【】\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, n)
  if (kind === 'AWS 短信') return { text: `[Opero ${levelText}] ${clean(m.title, 120)}${m.body ? ` - ${clean(m.body, 200)}` : ''}` }
  const vs = vars.length ? vars : ['content']
  const val = (v: string, i: number) => (/level|等级|lv/i.test(v) ? levelText : i === 0 || /content|title|msg|name|内容|标题/i.test(v) ? clean(m.title, 30) : clean(m.body || m.title, 30))
  return kind === '腾讯云短信' ? { params: vs.map(val) } : { params: Object.fromEntries(vs.map((v, i) => [v, val(v, i)])) }
}
