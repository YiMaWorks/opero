// 跑：cd code/server && npm test。短信：号码、模板变量、三家的请求怎么签怎么发（假的接口）、提醒渠道只接「严重」、改发只在严重时发短信
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-sms-'))
const db = await import('./db.ts')
await import('./api.ts')
const sms = await import('./sms.ts')
const hub = await import('./notifyhub.ts')
const { setSecret } = await import('./vault.ts')
const { match } = await import('./http.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

// 假的接口：记下每次请求，按地址回
const calls: { url: string; body: string; headers: Record<string, string> }[] = []
let reply: (url: string, body: string) => { status?: number; body: string } = () => ({ body: '{}' })
globalThis.fetch = (async (u: any, init: any = {}) => {
  const url = String(u)
  const body = String(init.body ?? '')
  calls.push({ url, body, headers: init.headers ?? {} })
  const r = reply(url, body)
  return new Response(r.body, { status: r.status ?? 200 })
}) as typeof fetch
const form = (b: string) => Object.fromEntries(new URLSearchParams(b))

test('号码：国内 11 位、+86、国外 +国家码；格式不对报出来', () => {
  assert.deepEqual(sms.phones('138 0013 8000, +8613900139000，+14155550100'), ['13800138000', '+8613900139000', '+14155550100'])
  assert.throws(() => sms.phones('abc'), /号码不对/)
})

test('模板变量：阿里云 ${x}、腾讯云 {1}', () => {
  assert.deepEqual(sms.varsOf('您的验证码${code}，${min}分钟内有效'), ['code', 'min'])
  assert.deepEqual(sms.varsOf('告警：{1}，等级{2}'), ['1', '2'])
})

test('提醒塞进模板：标题截短、去掉链接，等级变量放等级；AWS 发文字', () => {
  const m = { title: '生产 market 报错：NullPointerException at OrderService.pay https://x.com/a', level: 'critical', body: '' }
  const a = sms.alertInput('阿里云短信', ['content', 'level'], m, '严重')
  assert.equal((a.params as any).level, '严重')
  assert.ok((a.params as any).content.length <= 30 && !/https/.test((a.params as any).content))
  assert.deepEqual(Object.keys(sms.alertInput('腾讯云短信', ['1'], m, '严重').params as any), ['0'])
  assert.match(String(sms.alertInput('AWS 短信', [], m, '严重').text), /^\[Opero 严重\] 生产 market/)
})

test('阿里云：查签名 / 模板，发的时候号码合在一起、变量 JSON；报错翻成人话', async () => {
  const c = { kind: '阿里云短信', meta: { akId: 'LTAI1', sign: '错题本', templates: 'SMS_1,SMS_2' } }
  reply = (_u, b) => {
    const p = form(b)
    if (p.Action === 'QuerySmsSign') return { body: JSON.stringify({ Code: 'OK', SignStatus: 1 }) }
    if (p.Action === 'QuerySmsTemplate') return { body: JSON.stringify(p.TemplateCode === 'SMS_1' ? { Code: 'OK', TemplateStatus: 1, TemplateContent: '验证码${code}' } : { Code: 'OK', TemplateStatus: 2, Reason: '变量不规范' }) }
    if (p.Action === 'SendSms') return { body: JSON.stringify({ Code: 'OK', BizId: '1' }) }
    return { body: '{}' }
  }
  const r = await sms.check(c, 'sec')
  assert.equal(r.ok, false, '有一个模板没通过')
  assert.deepEqual(r.templates.map((t) => [t.code, t.ok, t.vars]), [['SMS_1', true, ['code']], ['SMS_2', false, []]])
  assert.match(r.msg, /签名「错题本」审核通过/)
  calls.length = 0
  const s = await sms.send(c, 'sec', { to: '13800138000,+8613900139000', template: 'SMS_1', params: { code: '1234' } })
  assert.equal(s.ok, true)
  const p = form(calls[0].body)
  assert.equal(p.PhoneNumbers, '13800138000,13900139000')
  assert.equal(p.SignName, '错题本')
  assert.equal(p.TemplateParam, '{"code":"1234"}')
  assert.ok(p.Signature && p.AccessKeyId === 'LTAI1')
  reply = () => ({ body: JSON.stringify({ Code: 'isv.BUSINESS_LIMIT_CONTROL', Message: '触发分钟级流控' }) })
  const f = await sms.send(c, 'sec', { to: '13800138000', template: 'SMS_1', params: { code: '1' } })
  assert.equal(f.ok, false)
  assert.match(f.msg, /限流/)
})

test('腾讯云：号码带 +86、变量按顺序；一个号码失败单独报', async () => {
  const c = { kind: '腾讯云短信', meta: { akId: 'AKID1', appId: '1400000001', sign: '错题本', templates: '123' } }
  reply = (_u, b) => {
    const j = JSON.parse(b)
    if (j.PhoneNumberSet) return { body: JSON.stringify({ Response: { SendStatusSet: [{ PhoneNumber: '+8613800138000', Code: 'Ok' }, { PhoneNumber: '+8613900139000', Code: 'LimitExceeded.PhoneNumberDailyLimit', Message: 'limit' }] } }) }
    return { body: JSON.stringify({ Response: {} }) }
  }
  calls.length = 0
  const s = await sms.send(c, 'sec', { to: '13800138000,13900139000', params: ['5678', '5'] })
  const j = JSON.parse(calls[0].body)
  assert.deepEqual(j.PhoneNumberSet, ['+8613800138000', '+8613900139000'])
  assert.deepEqual(j.TemplateParamSet, ['5678', '5'])
  assert.equal(j.TemplateId, '123')
  assert.equal(calls[0].headers['X-TC-Action'], 'SendSms')
  assert.deepEqual(s.sent, ['13800138000'])
  assert.match(s.failed[0].error, /今天发到上限/)
})

test('AWS：沙盒状态；发文字，一个号码一次', async () => {
  const c = { kind: 'AWS 短信', meta: { akId: 'AKIA1', region: 'ap-southeast-1' } }
  reply = (_u, b) => (form(b).Action === 'GetSMSSandboxAccountStatus' ? { body: '<IsInSandbox>true</IsInSandbox>' } : { body: '<MessageId>m1</MessageId>' })
  const r = await sms.check(c, 'sec')
  assert.equal(r.sandbox, true)
  assert.match(r.msg, /沙盒/)
  calls.length = 0
  const s = await sms.send(c, 'sec', { to: '+14155550100,13800138000', text: 'hello' })
  assert.equal(s.sent.length, 2)
  assert.match(calls[0].url, /sns\.ap-southeast-1\.amazonaws\.com/)
  assert.equal(form(calls[1].body).PhoneNumber, '+8613800138000')
  assert.match(calls[0].headers.authorization, /ap-southeast-1\/sns\/aws4_request/)
})

async function api(method: string, p: string, body?: any) {
  const url = new URL(`http://x${p}`)
  const m = match(method, url.pathname)!
  return (await m.r.h({ req: { headers: {}, socket: {} }, res: {}, url, params: m.params, body, sess: { verified: Date.now(), token: 't' } } as any)) as any
}

test('提醒渠道「短信」：读出模板变量、默认只接「严重」；没通过的模板不让加', async () => {
  db.put('credentials', { id: 'cs1', name: '错题短信', group: '短信', kind: '阿里云短信', env: '生产', meta: { akId: 'LTAI1', sign: '错题本', templates: 'SMS_9,SMS_8' } } as any)
  setSecret('cs1', 'sec')
  reply = (_u, b) => {
    const p = form(b)
    if (p.Action === 'QuerySmsSign') return { body: JSON.stringify({ Code: 'OK', SignStatus: 1 }) }
    if (p.Action === 'QuerySmsTemplate') return { body: JSON.stringify(p.TemplateCode === 'SMS_9' ? { Code: 'OK', TemplateStatus: 1, TemplateContent: 'Opero 提醒：${content}，请尽快处理' } : { Code: 'OK', TemplateStatus: 0 }) }
    return { body: JSON.stringify({ Code: 'OK' }) }
  }
  const n = await api('POST', '/api/notifiers', { kind: 'sms', cred: 'cs1', to: '13800138000', name: '我的手机' })
  assert.equal(n.tpl, 'SMS_9')
  assert.deepEqual(n.tplVars, ['content'])
  const ways = hub.config().ways
  assert.ok(ways.critical.channels.includes(n.id))
  assert.ok(!ways.high.channels.includes(n.id), '重要的不发短信')
  await assert.rejects(api('POST', '/api/notifiers', { kind: 'sms', cred: 'cs1', to: '13800138000', tpl: 'SMS_X' }).then(() => api('POST', '/api/notifiers', { kind: 'sms', cred: 'cs1', to: 'abc' })), /号码不对/)
})

test('手机没收到改发：等你决定的不改发短信，严重的才发', async () => {
  calls.length = 0
  hub.notify({ type: 'emp.decide', level: 'high', key: 'k-decide', title: '要你确认：重启 nginx' })
  await new Promise((ok) => setTimeout(ok, 50))
  assert.equal(calls.filter((c) => form(c.body).Action === 'SendSms').length, 0, '没装 App 也不改发短信')
  hub.notify({ type: 'issue.new', level: 'critical', key: 'k-crit', title: '生产 market 挂了' })
  await new Promise((ok) => setTimeout(ok, 200))
  const sent = calls.filter((c) => form(c.body).Action === 'SendSms')
  assert.ok(sent.length >= 1, '严重的发了短信')
  assert.match(JSON.parse(form(sent[0].body).TemplateParam).content, /生产 market 挂了/)
})
