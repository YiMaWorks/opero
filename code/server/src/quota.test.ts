// 跑：cd code/server && npm test。订阅账号用量：Claude 的 rate_limit_event 怎么记、还剩多少、挑账号看剩余、Codex app-server 怎么问
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-quota-'))
const db = await import('./db.ts')
const quota = await import('./quota.ts')
const runner = await import('./runner.ts')
const { setSecret } = await import('./vault.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

const inH = (h: number) => Math.round((Date.now() + h * 3600_000) / 1000) // 秒

test('Claude 的 rate_limit_event：utilization 是 0–1，resetsAt 是秒', () => {
  quota.noteClaude('c1', { status: 'allowed_warning', unifiedWindows: { five_hour: { utilization: 0.62, resetsAt: inH(3) }, seven_day: { utilization: 0.3, resetsAt: inH(72) } } })
  const q = quota.view('c1')!
  assert.equal(q.five?.used, 62)
  assert.equal(q.week?.used, 30)
  assert.ok(q.five!.resetsAt! > Date.now() + 2.9 * 3600_000)
  assert.equal(quota.remaining('c1'), 38, '两个窗口里少的那个')
  // 只报一个窗口（老版本）：另一个留着
  quota.noteClaude('c1', { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.5, resetsAt: inH(70) })
  assert.equal(quota.view('c1')!.week?.used, 50)
  assert.equal(quota.view('c1')!.five?.used, 62)
})

test('过了重置时间的窗口当满的；到上限是 0', () => {
  quota.noteClaude('c2', { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.99, resetsAt: inH(-1) } } })
  assert.equal(quota.remaining('c2'), 100)
  quota.noteClaude('c3', { status: 'rejected', unifiedWindows: { five_hour: { utilization: 1, resetsAt: inH(2) } } })
  assert.equal(quota.remaining('c3'), 0)
  assert.equal(quota.remaining('nope'), undefined)
})

test('挑账号：选了哪个就用哪个，没选用默认；到上限了也不自动换（主人自己换）', () => {
  for (const id of ['a1', 'a2', 'a3']) { db.put('credentials', { id, name: id, group: 'AI', kind: 'Token' } as any); setSecret(id, 'sk-ant-oat01-' + 'x'.repeat(60)) }
  db.kvSet('ai', { claudeAccounts: ['a1', 'a2', 'a3'], claudeCred: 'a1' })
  quota.noteClaude('a1', { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.78, resetsAt: inH(2) } } })
  quota.noteClaude('a2', { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0, resetsAt: inH(5) }, seven_day: { utilization: 1, resetsAt: inH(40) } } })
  quota.noteClaude('a3', { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: inH(2) } } })
  assert.equal(runner.pickAccount('claude'), 'a1', '没选：用默认的 a1，不挑剩得多的')
  assert.equal(runner.pickAccount('claude', { claudeAccount: 'a3' } as any), 'a3', '选了 a3 就用 a3')
  assert.equal(runner.pickAccount('claude', { claudeAccount: 'a2' } as any), 'a2', '选的 a2 一周的用完了：也不换')
  assert.match(runner.whyNot('a2'), /用量用完了/)
  runner.markLimited('a1', 3600_000)
  assert.equal(runner.pickAccount('claude'), 'a1', '默认的标了到上限：也不换')
  assert.match(runner.whyNot('a1'), /到上限了/)
  // 标了以后又读到 a1 还有剩：不算到上限了
  quota.noteClaude('a1', { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: inH(2) } } })
  assert.equal(runner.isLimited('a1'), false)
})

test('到上限的恢复时间：按提示里的时区算，有秒数用秒数', () => {
  const now = Date.UTC(2026, 11, 9, 9, 0) // 北京 17:00
  assert.equal(runner.resetIn('5-hour limit reached ∙ resets 7pm (Asia/Shanghai)', undefined, now), 2 * 3600_000)
  assert.equal(runner.resetIn('limit reached ∙ resets 3pm (Asia/Shanghai)', undefined, now), 22 * 3600_000, '已经过了就是明天')
  assert.equal(runner.resetIn('Claude AI usage limit reached|' + Math.floor((now + 5400_000) / 1000), undefined, now), 5400_000)
  assert.equal(runner.resetIn('rate limit', undefined, now), 3600_000)
})

test('Codex：一行一个 JSON 问 app-server，primary / secondary 按窗口长度认', async () => {
  // 假的 codex：读到 id 2 的请求就回用量
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-fakecodex-'))
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fake = path.join(dir, 'codex')
  fs.writeFileSync(fake, `#!/usr/bin/env node
let buf = ''
process.stdin.on('data', (b) => {
  buf += b
  for (const line of buf.split('\\n').slice(0, -1)) {
    const j = JSON.parse(line)
    if (j.id === 1) console.log(JSON.stringify({ id: 1, result: { userAgent: 'x' } }))
    if (j.id === 2) console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: ${inH(100)} }, secondary: { usedPercent: 40, windowDurationMins: 300, resetsAt: ${inH(4)} }, planType: 'plus' } } }))
  }
  buf = buf.split('\\n').pop()
})
`, { mode: 0o755 })
  const q = await quota.pollCodex('x1', {}, [fake, []])
  assert.equal(q.five?.used, 40, '300 分钟那个是 5 小时')
  assert.equal(q.week?.used, 12, '10080 分钟那个是一周')
  assert.equal(q.plan, 'plus')
  assert.equal(quota.remaining('x1'), 60)
  // 没装 / 回不了话：记原因，不报错
  const bad = await quota.pollCodex('x2', {}, ['/bin/true', []])
  assert.ok(bad.err)
})

test('Claude 官方用量接口：两个窗口一起记（utilization 是 0–100，resets_at 是时间字符串），不通说清楚原因', async () => {
  const real = globalThis.fetch
  try {
    let auth = ''
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      assert.equal(String(u), 'https://api.anthropic.com/api/oauth/usage')
      auth = String((init?.headers as Record<string, string>).Authorization)
      return new Response(JSON.stringify({ five_hour: { utilization: 6, resets_at: new Date(Date.now() + 2 * 3600_000).toISOString() }, seven_day: { utilization: 36, resets_at: new Date(Date.now() + 5 * 86400_000).toISOString() }, seven_day_opus: null }))
    }) as typeof fetch
    const r = await quota.readClaude('c9', 'sk-ant-oat01-x')
    assert.ok(r.ok)
    assert.equal(auth, 'Bearer sk-ant-oat01-x')
    const q = quota.view('c9')!
    assert.equal(q.five?.used, 6)
    assert.equal(q.week?.used, 36)
    assert.equal(q.src, 'poll')
    assert.ok(q.five!.resetsAt! > Date.now() + 1.9 * 3600_000)
    globalThis.fetch = (async () => new Response('{"error":{"message":"OAuth token does not meet scope requirement"}}', { status: 403 })) as typeof fetch
    const bad = await quota.readClaude('c9', 't')
    assert.ok(!bad.ok && bad.status === 403 && bad.noScope && /setup-token/.test(bad.why), '权限不够说清楚')
    assert.equal(quota.view('c9')!.week?.used, 36, '没问到不动原来的数')
    globalThis.fetch = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: new Error('connect ETIMEDOUT') }) }) as typeof fetch
    const down = await quota.readClaude('c9', 't2') // 换个令牌（上面那个已经记成「查不了」）
    assert.ok(!down.ok && down.status === 0 && /网络出口/.test(down.why), '连不上指到网络出口')
  } finally { globalThis.fetch = real }
})

test('官方用量接口限流（429）：按 Retry-After 等，等的时候不再去问，连着限流翻倍；问到了就清掉', async () => {
  const real = globalThis.fetch
  let calls = 0
  try {
    globalThis.fetch = (async () => { calls++; return new Response('Rate limited. Please try again later.', { status: 429, headers: { 'retry-after': '120' } }) }) as typeof fetch
    const a = await quota.readClaude('c10', 't')
    assert.ok(!a.ok && a.status === 429 && /一直限流/.test(a.why), '从没问到过的账号：一直限流')
    const q1 = quota.quotaOf('c10')!
    assert.ok(q1.retryAt! >= Date.now() + 9 * 60_000, '没说多久就至少 10 分钟（120 秒比 10 分钟短）')
    const b = await quota.readClaude('c10', 't')
    assert.ok(!b.ok && b.status === 429)
    assert.equal(calls, 1, '等的时候不去问')
    // 到点再问又被限流：翻倍
    db.kvSet('quota', { ...db.kvGet<Record<string, unknown>>('quota', {}), c10: { ...q1, retryAt: Date.now() - 1 } })
    await quota.readClaude('c10', 't')
    assert.equal(quota.quotaOf('c10')!.backoff, 2 * q1.backoff!)
    // 到点问到了：清掉
    db.kvSet('quota', { ...db.kvGet<Record<string, unknown>>('quota', {}), c10: { ...quota.quotaOf('c10')!, retryAt: Date.now() - 1 } })
    globalThis.fetch = (async () => new Response(JSON.stringify({ five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3600_000).toISOString() }, seven_day: null }))) as typeof fetch
    assert.ok((await quota.readClaude('c10', 't')).ok)
    const q = quota.quotaOf('c10')!
    assert.equal(q.retryAt, undefined)
    assert.equal(q.err, undefined)
    assert.equal(q.five?.used, 10)
  } finally { globalThis.fetch = real }
})

test('官方用量接口对某个账号从没问到过、一直 429：说成「一直限流」，点刷新改用测试请求（pollBlocked）；问到过的才是「查得太勤」', async () => {
  const real = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response('Rate limited.', { status: 429 })) as typeof fetch
    const a = await quota.readClaude('c11', 't')
    assert.ok(!a.ok && /一直限流/.test(a.why))
    assert.equal(quota.pollBlocked('c11'), true)
    // 问到过一次的账号再被限流：是查得太勤，不算一直限流
    globalThis.fetch = (async () => new Response(JSON.stringify({ five_hour: { utilization: 1, resets_at: null }, seven_day: { utilization: 2, resets_at: null } }))) as typeof fetch
    assert.ok((await quota.readClaude('c12', 't')).ok)
    globalThis.fetch = (async () => new Response('Rate limited.', { status: 429 })) as typeof fetch
    const b = await quota.readClaude('c12', 't')
    assert.ok(!b.ok && /查得太勤/.test(b.why))
    assert.equal(quota.pollBlocked('c12'), false)
  } finally { globalThis.fetch = real }
})

test('令牌权限不够（403 user:profile，setup-token）：记住这个令牌、不再问；干活报的用量不会把它冲掉；换了令牌再试', async () => {
  const real = globalThis.fetch
  let calls = 0
  try {
    globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'OAuth token does not meet scope requirement user:profile', details: { error_code: 'oauth_scope_insufficient' } } }), { status: 403 }) }) as typeof fetch
    const a = await quota.readClaude('c13', 'tok-A')
    assert.ok(!a.ok && a.status === 403 && a.noScope)
    assert.equal(quota.quotaOf('c13')!.err, undefined, '只是查不了，不当成出错')
    await quota.readClaude('c13', 'tok-A')
    assert.equal(calls, 1, '同一个令牌不再问')
    quota.noteClaude('c13', { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.07, resetsAt: inH(3) }, seven_day: { utilization: 0.26, resetsAt: inH(90) } } }, 'probe')
    const q = quota.quotaOf('c13')!
    assert.equal(q.five?.used, 7)
    assert.equal(q.week?.used, 26)
    assert.ok(q.pollNo, '测试请求记的用量不冲掉「查不了」')
    await quota.readClaude('c13', 'tok-A')
    assert.equal(calls, 1)
    await quota.readClaude('c13', 'tok-B')
    assert.equal(calls, 2, '换了令牌（比如重新完整登录）再试')
  } finally { globalThis.fetch = real }
})

test('Codex 的上限：认「try again at 具体日期」（可以是几周后，不封顶 7 天）和「try again in N 天 N 小时」', () => {
  const now = new Date(2026, 11, 31, 11, 20).getTime() // 本地时间 12-31 11:20
  const msg = "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Jan 19th, 2027 10:30 AM."
  assert.equal(runner.resetIn(msg, undefined, now), new Date(2027, 0, 19, 10, 30).getTime() - now)
  assert.equal(runner.resetIn('try again at Feb 3rd, 2027 3:05 PM.', undefined, now), new Date(2027, 1, 3, 15, 5).getTime() - now)
  assert.equal(runner.resetIn('try again at Jan 2nd 9:00 AM', undefined, now), new Date(2027, 0, 2, 9, 0).getTime() - now, '没写年份、日子已过：明年')
  assert.equal(runner.resetIn('Try again in 2 days 3 hours.', undefined, now), (2 * 24 + 3) * 3600_000)
  assert.equal(runner.resetIn('try again in 45 minutes', undefined, now), 45 * 60_000)
})
