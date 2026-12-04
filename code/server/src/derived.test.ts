// 跑：cd code/server && npm test。派生凭证：随机密码、建库建账号的语句、给人看的打码、随机密钥存进保险箱并开给员工、换值、名字校验
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-derived-'))
const { get, put } = await import('./db.ts')
const { getSecret } = await import('./vault.ts')
const d = await import('./derived.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

test('随机密码：够长、只有字母数字（写进 SQL / .env 不用转义）、每次不一样', () => {
  const a = d.genSecret(), b = d.genSecret()
  assert.equal(a.length, 28)
  assert.match(a, /^[A-Za-z0-9]+$/)
  assert.notEqual(a, b)
  assert.equal(d.genSecret(64).length, 64)
})

test('MySQL：建库（不存在才建）、建账号、只给这个库的权限；只读只给 SELECT', () => {
  const rw = d.dbSql('MySQL', 'cuoti', 'cuoti', 'Pw123', 'rw', false)
  assert.deepEqual(rw.main, [
    'CREATE DATABASE IF NOT EXISTS `cuoti` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
    "CREATE USER 'cuoti'@'%' IDENTIFIED BY 'Pw123'",
    "GRANT ALL PRIVILEGES ON `cuoti`.* TO 'cuoti'@'%'",
  ])
  assert.match(d.dbSql('MariaDB', 'shop', 'shop_ro', 'x', 'ro', true).main[2], /GRANT SELECT, SHOW VIEW ON `shop`\.\* TO 'shop_ro'/)
})

test('PostgreSQL：新库读写 = 库的所有者；已有库 / 只读的进库里给 schema 权限', () => {
  assert.deepEqual(d.dbSql('PostgreSQL', 'cuoti', 'cuoti', 'P', 'rw', false), { main: [`CREATE ROLE "cuoti" LOGIN PASSWORD 'P'`, 'CREATE DATABASE "cuoti" OWNER "cuoti"'], inDb: [] })
  const ro = d.dbSql('PostgreSQL', 'shop', 'shop_ro', 'P', 'ro', true)
  assert.ok(ro.main.includes('GRANT CONNECT ON DATABASE "shop" TO "shop_ro"'))
  assert.ok(ro.inDb.some((s) => /GRANT SELECT ON ALL TABLES/.test(s)))
  assert.ok(!ro.main.some((s) => /CREATE DATABASE/.test(s)), '已有的库不再建')
})

test('名字不对、密码不是字母数字、不支持的库：拒绝（不拼奇怪的 SQL）', () => {
  assert.throws(() => d.dbSql('MySQL', 'a;drop', 'u', 'p', 'rw', false), /字母/)
  assert.throws(() => d.dbSql('MySQL', 'db', "u'--", 'p', 'rw', false), /字母/)
  assert.throws(() => d.dbSql('MySQL', 'db', 'u', "p'x", 'rw', false), /密码/)
  assert.throws(() => d.dbSql('Oracle', 'db', 'u', 'p', 'rw', false), /还不能/)
})

test('给人看的语句：密码打码', () => {
  const s = d.showSql(d.dbSql('MySQL', 'db', 'u', 'SECRETPW', 'rw', false).main, 'SECRETPW')
  assert.ok(!s.includes('SECRETPW'))
  assert.match(s, /IDENTIFIED BY '••••••'/)
})

test('随机密钥：存进保险箱、记来历、开给要的员工；重名拒绝；换值', async () => {
  put('employees', { id: 'e1', name: '嘉琪', creds: [] } as any)
  const c = d.createSecret({ name: 'cuoti · JWT_SECRET', length: 48, by: get<any>('employees', 'e1'), ws: 'w1' })
  const v = getSecret(c.id)!
  assert.equal(v.length, 48)
  assert.equal(c.meta?.derived, 'secret')
  assert.equal(c.meta?.by, 'e1')
  assert.ok(get<any>('employees', 'e1').creds.includes(c.id))
  assert.match(d.originOf(c), /随机生成 · 嘉琪 要的/)
  assert.throws(() => d.createSecret({ name: 'cuoti · JWT_SECRET' }), /已经有/)
  await d.rotate(c)
  assert.notEqual(getSecret(c.id), v)
  assert.equal(getSecret(c.id)!.length, 48)
})

test('SSH 密钥：OpenSSH 格式的 ed25519 私钥（ssh2 能读）、公钥一行带 comment', async () => {
  const utils = ((await import('ssh2')) as any).default?.utils ?? ((await import('ssh2')) as any).utils
  const p = d.sshKeyPair('opero-test')
  const k = utils.parseKey(p.privateKey) as any
  assert.ok(!(k instanceof Error), String(k))
  assert.equal(k.type, 'ssh-ed25519')
  assert.equal(k.getPublicSSH().toString('base64'), p.blob)
  assert.match(p.publicKey, /^ssh-ed25519 \S+ opero-test$/)
  const { spawnSync } = await import('node:child_process')
  if (spawnSync('sh', ['-c', 'command -v ssh-keygen']).status === 0) {
    const f = path.join(process.env.OPERO_DATA!, 'k')
    fs.writeFileSync(f, p.privateKey, { mode: 0o600 })
    assert.ok(spawnSync('ssh-keygen', ['-y', '-f', f]).stdout.toString().startsWith(`ssh-ed25519 ${p.blob}`), 'ssh-keygen 认这把私钥')
  }
})

test('authorized_keys：加一把（重复不加）、只摘自己那把，别的行不动', async () => {
  const { spawnSync } = await import('node:child_process')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-home-'))
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-bin-'))
  fs.writeFileSync(path.join(bin, 'getent'), `#!/bin/sh\necho "deploy:x:1000:1000::${home}:/bin/sh"\n`, { mode: 0o755 })
  fs.mkdirSync(path.join(home, '.ssh'))
  fs.writeFileSync(path.join(home, '.ssh/authorized_keys'), 'ssh-rsa AAAAOTHER someone\n')
  const run = (cmd: string) => spawnSync('sh', ['-c', cmd], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).stdout.toString()
  const p = d.sshKeyPair('opero-x')
  assert.match(run(d.authKeysCmd('deploy', p.publicKey, null)), /OPERO_OK/)
  run(d.authKeysCmd('deploy', p.publicKey, null))
  let ak = fs.readFileSync(path.join(home, '.ssh/authorized_keys'), 'utf8')
  assert.equal(ak.split('\n').filter((l) => l.includes(p.blob)).length, 1, '重复加只留一行')
  run(d.authKeysCmd('deploy', null, p.blob))
  ak = fs.readFileSync(path.join(home, '.ssh/authorized_keys'), 'utf8')
  assert.ok(!ak.includes(p.blob))
  assert.ok(ak.includes('AAAAOTHER'), '别人的公钥不动')
  assert.throws(() => d.authKeysCmd('root; rm -rf /', null, null), /用户名/)
  fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(bin, { recursive: true, force: true })
})

test('一个凭证存好几样：{{secret:名字.哪一样}} 换成那一样；不写哪一样报清楚有哪些', async () => {
  const { setSecret } = await import('./vault.ts')
  const { fillSecrets } = await import('./secrets.ts')
  put('credentials', { id: 'wx1', name: 'cuoti 小程序', group: '其它', kind: '微信小程序', env: '生产', meta: { appid: 'wx123', parts: 'appSecret,uploadKey' }, aiAllowed: true, updated: '' } as any)
  setSecret('wx1', JSON.stringify({ appSecret: 'S3cr3t', uploadKey: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----' }))
  const emp = { id: 'e9', name: 'x', creds: ['wx1'] } as any
  const r = fillSecrets('SECRET={{secret:cuoti 小程序.appSecret}}', emp) as { text: string; secrets: string[] }
  assert.equal(r.text, 'SECRET=S3cr3t')
  assert.deepEqual(r.secrets, ['S3cr3t'])
  assert.match((fillSecrets('{{secret:cuoti 小程序}}', emp) as { error: string }).error, /\{\{secret:cuoti 小程序\.appSecret\}\}/)
  assert.match((fillSecrets('{{secret:cuoti 小程序.nope}}', emp) as { error: string }).error, /没有「nope」/)
})
