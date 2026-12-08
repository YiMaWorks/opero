// 跑：cd code/server && npm test。项目配置：值（普通 / 凭证 / 凭证里的一样）、.env 只改 Opero 那一段、同名旧行去掉、写两次不重复、JSON 整个写
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-cfg-'))
const { put } = await import('./db.ts')
const { setSecret } = await import('./vault.ts')
const pc = await import('./projconfig.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

put('credentials', { id: 'c1', name: 'cuoti · WX_TOKEN', group: '其它', kind: '随机密钥', env: '生产', aiAllowed: true, updated: '' } as any)
setSecret('c1', 'Tok3n')
put('credentials', { id: 'c2', name: '微信支付', group: '支付', kind: '微信支付', env: '生产', meta: { parts: 'apiV3Key' }, aiAllowed: true, updated: '' } as any)
setSecret('c2', JSON.stringify({ apiV3Key: 'K'.repeat(32) }))
const cfg = { items: [{ key: 'APP_ID', value: 'wx123' }, { key: 'WX_TOKEN', cred: 'c1' }, { key: 'PAY_V3', cred: 'c2', part: 'apiV3Key' }, { key: 'GREETING', value: 'hi "there" $HOME' }] }

test('值：普通的原样，凭证取值，好几样的取那一样；要抹掉的是秘密的值', () => {
  const r = pc.render(cfg)
  assert.match(r.text, /^# >>> Opero/)
  assert.match(r.text, /^APP_ID=wx123$/m)
  assert.match(r.text, /^WX_TOKEN=Tok3n$/m)
  assert.match(r.text, new RegExp(`^PAY_V3=${'K'.repeat(32)}$`, 'm'))
  assert.match(r.text, /^GREETING="hi \\"there\\" \\\$HOME"$/m)
  assert.deepEqual(r.secrets.sort(), ['K'.repeat(32), 'Tok3n'].sort())
  assert.deepEqual(pc.render({ items: [{ key: 'X', cred: 'gone' }] }).problems, ['X：引用的凭证不在了'])
  assert.deepEqual(JSON.parse(pc.render({ ...cfg, format: 'json' }).text).APP_ID, 'wx123')
})

test('.env：只换 Opero 那一段、同名旧行去掉、别的行不动；写两次只有一段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-app-'))
  fs.writeFileSync(path.join(dir, '.env'), 'DB_HOST=127.0.0.1\nWX_TOKEN=old\nexport APP_ID=old\n# 注释\n')
  const run = () => spawnSync('bash', ['-c', pc.writeCmd(dir, cfg)], { env: { ...process.env, OPERO_CFG: pc.render(cfg).text } }).stdout.toString()
  assert.match(run(), /OPERO_OK/)
  run()
  const t = fs.readFileSync(path.join(dir, '.env'), 'utf8')
  assert.equal((t.match(/# >>> Opero/g) ?? []).length, 1)
  assert.ok(t.includes('DB_HOST=127.0.0.1') && t.includes('# 注释'), '别的行不动')
  assert.ok(!t.includes('WX_TOKEN=old') && !t.includes('APP_ID=old'), '同名旧行去掉')
  assert.match(t, /^WX_TOKEN=Tok3n$/m)
  assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o777, 0o600)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('文件路径只能写部署目录里的相对路径', () => {
  assert.equal(pc.checkFile('.env'), undefined)
  assert.equal(pc.checkFile('config/app.json'), undefined)
  assert.ok(pc.checkFile('../etc/passwd'))
  assert.ok(pc.checkFile('/etc/passwd'))
  assert.ok(pc.checkFile('a b'))
})
