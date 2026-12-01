// 跑：cd code/server && npm test。2026-12-01 安全审核修的几条：伪造 IP、刚装好谁先访问谁当主人、配对码能猜
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-sec-'))
await import('./api.ts')
const { match, clientIp } = await import('./http.ts')
const auth = await import('./auth.ts')
const { setupToken } = await import('./setuptoken.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

const req = (peer: string, headers: Record<string, string> = {}) => ({ socket: { remoteAddress: peer }, headers } as any)
async function call(method: string, p: string, body: unknown, peer: string, headers: Record<string, string> = {}) {
  const url = new URL(`http://x${p}`)
  const m = match(method, url.pathname)!
  const r = req(peer, headers)
  return m.r.h({ req: r, res: { setHeader() {}, getHeader() {} }, url, params: m.params, body, ip: clientIp(r), sess: null } as any)
}

test('IP：只有本机反向代理传来的 X-Forwarded-For 才认，取最后一段；外面直接连的自己填的不认', () => {
  assert.equal(clientIp(req('203.0.113.9', { 'x-forwarded-for': '1.2.3.4' })), '203.0.113.9', '直接连进来，自己填的头不认')
  assert.equal(clientIp(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' })), '1.2.3.4', '本机 nginx 传的认')
  assert.equal(clientIp(req('::ffff:127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 5.5.5.5' })), '5.5.5.5', '追加式代理：取最后一段（最近那层代理加的）')
  assert.equal(clientIp(req('::ffff:198.51.100.7')), '198.51.100.7')
})

test('第一次设主人：外面来的要一次性口令，本机直接连的不用；设好口令就作废', async () => {
  const body = { email: 'o@x.com', password: 'password123' }
  await assert.rejects(call('POST', '/api/auth/setup', body, '203.0.113.9'), (e: any) => e.code === 'SETUP_TOKEN')
  await assert.rejects(call('POST', '/api/auth/setup', { ...body, setupToken: 'wrong' }, '127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }), (e: any) => e.code === 'SETUP_TOKEN', '经代理来的也要口令')
  const tok = setupToken()
  assert.deepEqual(await call('POST', '/api/auth/setup', { ...body, setupToken: tok }, '203.0.113.9'), { ok: true })
  assert.ok(auth.owner())
  assert.ok(!fs.existsSync(path.join(process.env.OPERO_DATA!, 'setup-token')), '设好就删')
})

test('配对码：先看限流再验码（猜对的不会因为 429 暴露）；所有来源加起来猜错 30 次，现有的码全作废', async () => {
  const { code } = await call('POST', '/api/app/pair-code', {}, '127.0.0.1') as { code: string }
  // 同一个 IP 错 8 次以后，连对的码也回 429（不再区分对错）
  for (let i = 0; i < 8; i++) await assert.rejects(call('POST', '/api/app/pair', { code: '000000' }, '198.51.100.1'), (e: any) => e.code === 'PAIR')
  await assert.rejects(call('POST', '/api/app/pair', { code }, '198.51.100.1'), (e: any) => e.status === 429)
  // 换着 IP 猜：总共错满 30 次，码作废，猜对也没用
  for (let i = 0; i < 30; i++) await assert.rejects(call('POST', '/api/app/pair', { code: '000001' }, `198.51.101.${i}`))
  await assert.rejects(call('POST', '/api/app/pair', { code }, '198.51.102.1'), (e: any) => e.code === 'PAIR', '码已经作废')
  // 重新点一个就能配对
  const again = await call('POST', '/api/app/pair-code', {}, '127.0.0.1') as { code: string }
  const r = await call('POST', '/api/app/pair', { code: again.code, deviceId: 'd1', name: '手机' }, '198.51.103.1') as { deviceToken: string }
  assert.ok(r.deviceToken)
})

// ---------- 中低风险那几条 ----------
import crypto from 'node:crypto'

test('待接入服务器：不带令牌谁都能来登记，所以限数量（总共 10 台、同一个 IP 3 台）', async () => {
  const agents = await import('./agents.ts')
  const keys = await import('./keys.ts')
  const knock = (ip: string) => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64')
    const ts = String(Date.now())
    const body = Buffer.from('{}')
    const sig = crypto.sign(null, Buffer.from(keys.agentPayload('POST', '/api/agent/register', ts, body)), privateKey).toString('base64')
    return agents.authSigned({ 'x-opero-agent-pub': raw, 'x-opero-ts': ts, 'x-opero-sig': sig, 'x-opero-host': 'h' }, 'POST', '/api/agent/register', body, ip)
  }
  for (let i = 0; i < 3; i++) assert.equal((knock('203.0.113.50') as any).code, 'PENDING')
  assert.equal((knock('203.0.113.50') as any).code, 'PENDING_FULL', '同一个 IP 第 4 台')
  for (let i = 0; i < 7; i++) assert.equal((knock(`203.0.113.${60 + i}`) as any).code, 'PENDING')
  assert.equal((knock('203.0.113.99') as any).code, 'PENDING_FULL', '总共满 10 台')
})

test('Webhook：猜错的限流；设了签名的要验（GitHub / GitLab / X-Opero-Signature）；每分钟最多 10 次', async () => {
  const db = await import('./db.ts')
  const { setSecret } = await import('./vault.ts')
  db.put('employees', { id: 'eh', name: '值班', budget: -1 } as any)
  db.put('triggers', { id: 'th', name: 'hook', kind: 'Webhook', rule: '', employee: 'eh', enabled: true, last: '', hookToken: 'tok-abc', hookSigned: true } as any)
  setSecret('hook-th', 'whsec')
  const hook = async (token: string, body: string, headers: Record<string, string>, peer = '198.51.100.200') => {
    const url = new URL(`http://x/hook/${token}`)
    const m = match('POST', url.pathname)!
    const r = req(peer, headers)
    return m.r.h({ req: r, res: {}, url, params: m.params, raw: Buffer.from(body), ip: clientIp(r) } as any)
  }
  const sig = 'sha256=' + crypto.createHmac('sha256', 'whsec').update('{"a":1}').digest('hex')
  await assert.rejects(hook('tok-abc', '{"a":1}', {}), (e: any) => e.status === 401, '没签名')
  await assert.rejects(hook('tok-abc', '{"a":1}', { 'x-hub-signature-256': 'sha256=00' }, '198.51.100.201'), (e: any) => e.status === 401, '签名不对')
  assert.deepEqual(await hook('tok-abc', '{"a":1}', { 'x-hub-signature-256': sig }, '198.51.100.202'), { ok: true }, 'GitHub 签名')
  assert.deepEqual(await hook('tok-abc', '{"a":1}', { 'x-gitlab-token': 'whsec' }, '198.51.100.202'), { ok: true }, 'GitLab 口令')
  for (let i = 0; i < 8; i++) await hook('tok-abc', '{"a":1}', { 'x-opero-signature': sig }, '198.51.100.202')
  await assert.rejects(hook('tok-abc', '{"a":1}', { 'x-opero-signature': sig }, '198.51.100.202'), (e: any) => e.status === 429, '一分钟第 11 次')
  for (let i = 0; i < 8; i++) await assert.rejects(hook(`guess-${i}`, '', {}, '198.51.100.203'))
  await assert.rejects(hook('tok-abc', '', {}, '198.51.100.203'), (e: any) => e.status === 429, '猜错太多的 IP 被限流')
})

test('脱敏：base64（各种对齐）、倒序、十六进制、URL 编码的密钥也遮住', async () => {
  const { scrub } = await import('./vault.ts')
  const sec = 'sk-live-AbC123xyz987QWE'
  const b = Buffer.from(sec)
  for (const v of [sec, [...sec].reverse().join(''), b.toString('base64'), Buffer.concat([Buffer.from('x'), b]).toString('base64'), Buffer.concat([Buffer.from('xy'), b, Buffer.from('tail')]).toString('base64'), b.toString('base64url'), b.toString('hex'), encodeURIComponent(sec), Buffer.from('user:' + sec).toString('base64')])
    assert.match(scrub(`out: ${v} end`, [sec]), /••••/, v)
  assert.equal(scrub('hello world', [sec]), 'hello world')
})

test('两步验证：票不对时不核对验证码（不会把动态码 / 恢复码消耗掉）', async () => {
  const mfa = await import('./mfa.ts')
  const db = await import('./db.ts')
  db.kvSet('mfa', { ...mfa.mfa(), enabled: true, recovery: [crypto.createHash('sha256').update('rc-1234-5678').digest('hex')] })
  const before = mfa.mfa().recovery.length
  await assert.rejects(call('POST', '/api/auth/mfa', { ticket: 'fake', code: 'rc-1234-5678' }, '198.51.100.210'), (e: any) => e.code === 'LOGIN')
  assert.equal(mfa.mfa().recovery.length, before, '恢复码还在')
})

test('意外出错：没登录的只拿到编号，看不到内部报错原文；登录了的照样看到原文（方便排查）', () => {
  const main = fs.readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
  assert.match(main, /const inside = !!\(c\.sess \|\| c\.device \|\| c\.agent\)/)
  assert.match(main, /inside \? `出错了：\$\{\(e as Error\)\.message\}` : `出错了（编号 \$\{ref\}/)
})
