// 跑：cd code/server && npm test。签名会重写文件：签完要把属主和权限改回签之前的（经 Agent 以 root、umask 077 签，包会变成 0600，Opero 读不了）
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-sign-'))
const db = await import('./db.ts')
const { setSecret } = await import('./vault.ts')
const { signDir, signFile } = await import('./signing.ts')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-sign-out-'))
after(() => { fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }) })

// 假的 apksigner / jarsigner：像真的一样重写文件（新文件按 umask 077 是 0600）；--out 时写到新文件
const bin = path.join(dir, 'bin')
fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, 'apksigner'), `#!/bin/sh
[ "$1" = verify ] && { echo ok; exit 0; }
out=""; last=""
while [ $# -gt 0 ]; do case "$1" in --out) out="$2"; shift 2 ;; *) last="$1"; shift ;; esac; done
src="$last"; dst="\${out:-$last}"
cat "$src" > "$src.tmp"; echo signed >> "$src.tmp"; rm -f "$dst"; mv "$src.tmp" "$dst"
`, { mode: 0o755 })
fs.writeFileSync(path.join(bin, 'jarsigner'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
fs.writeFileSync(path.join(bin, 'java'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
process.env.PATH = `${bin}:${process.env.PATH}`

db.put('credentials', { id: 'k1', name: '测试证书', group: '签名证书', kind: '安卓签名', env: '测试', usedBy: [] } as any)
setSecret('k1', JSON.stringify({ keystore: Buffer.from('ks').toString('base64'), storePass: 'pass123', alias: 'a' }))
const local = { id: 'local', name: 'Opero 这台' } as any
const mode = (f: string) => (fs.statSync(f).mode & 0o777).toString(8)

test('发布签名（signDir）：签完权限改回签之前的，内容是签过的', async () => {
  const out = path.join(dir, 'out')
  fs.mkdirSync(out)
  const apk = path.join(out, 'app.apk')
  fs.writeFileSync(apk, 'APK', { mode: 0o644 })
  fs.chmodSync(apk, 0o644)
  const r = await signDir(local, out, 'k1')
  assert.ok(r.ok, r.msg)
  assert.match(r.msg, /签了 1 个/)
  assert.match(fs.readFileSync(apk, 'utf8'), /signed/)
  assert.equal(mode(apk), '644', '不是 600')
})

test('员工签名（signFile）：签好的新文件照原来那个的权限', async () => {
  const apk = path.join(dir, 'mine.apk')
  fs.writeFileSync(apk, 'APK')
  fs.chmodSync(apk, 0o664)
  const r = await signFile(local, apk, 'k1')
  assert.ok(r.ok, r.msg)
  const signed = path.join(dir, 'mine-signed.apk')
  assert.ok(fs.existsSync(signed))
  assert.equal(mode(signed), '664')
})
