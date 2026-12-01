// 跑：cd code/server && npm test。App 自动更新：存 apk 时从包里读包名和编译号；/api/app/update 按包名找、按设备装的认测试 / 正式、有更大的才给
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { PassThrough } from 'node:stream'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-appup-'))
const db = await import('./db.ts')
await import('./api.ts')
const packages = await import('./packages.ts')
const { apkInfo, parseManifest } = await import('./apkinfo.ts')
const { match } = await import('./http.ts')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-apk-'))
after(() => { fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true }) })

// ---- 造一个最小的 apk：二进制 AndroidManifest.xml（UTF-16 字符串池 + <manifest package versionCode versionName>）放进 zip ----
function axml(appId: string, code: number, name: string, utf8 = false): Buffer {
  const strs = ['manifest', 'package', 'versionCode', 'versionName', appId, name]
  const enc = strs.map((s) => {
    if (utf8) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([s.length, b.length]), b, Buffer.from([0])]) }
    const b = Buffer.from(s, 'utf16le'); const h = Buffer.alloc(2); h.writeUInt16LE(s.length); return Buffer.concat([h, b, Buffer.alloc(2)])
  })
  const offs = Buffer.alloc(4 * strs.length); let o = 0
  enc.forEach((e, i) => { offs.writeUInt32LE(o, i * 4); o += e.length })
  let body = Buffer.concat(enc); if (body.length % 4) body = Buffer.concat([body, Buffer.alloc(4 - (body.length % 4))])
  const ph = Buffer.alloc(28)
  ph.writeUInt16LE(0x0001, 0); ph.writeUInt16LE(28, 2); ph.writeUInt32LE(28 + offs.length + body.length, 4)
  ph.writeUInt32LE(strs.length, 8); ph.writeUInt32LE(0, 12); ph.writeUInt32LE(utf8 ? 0x100 : 0, 16); ph.writeUInt32LE(28 + offs.length, 20); ph.writeUInt32LE(0, 24)
  const pool = Buffer.concat([ph, offs, body])
  // 属性：package（字符串）、versionCode（整数 0x10）、versionName（字符串）
  const attr = (nameIdx: number, raw: number, type: number, data: number) => { const a = Buffer.alloc(20); a.writeUInt32LE(0xffffffff, 0); a.writeUInt32LE(nameIdx, 4); a.writeInt32LE(raw, 8); a.writeUInt16LE(8, 12); a[14] = 0; a[15] = type; a.writeUInt32LE(data, 16); return a }
  const attrs = Buffer.concat([attr(1, 4, 0x03, 4), attr(2, -1, 0x10, code), attr(3, 5, 0x03, 5)])
  const ext = Buffer.alloc(20)
  ext.writeUInt32LE(0xffffffff, 0); ext.writeUInt32LE(0, 4); ext.writeUInt16LE(20, 8); ext.writeUInt16LE(20, 10); ext.writeUInt16LE(3, 12)
  const eh = Buffer.alloc(16); eh.writeUInt16LE(0x0102, 0); eh.writeUInt16LE(16, 2); eh.writeUInt32LE(16 + ext.length + attrs.length, 4)
  const el = Buffer.concat([eh, ext, attrs])
  const head = Buffer.alloc(8); head.writeUInt16LE(0x0003, 0); head.writeUInt16LE(8, 2); head.writeUInt32LE(8 + pool.length + el.length, 4)
  return Buffer.concat([head, pool, el])
}
function zip(name: string, data: Buffer): Buffer {
  const comp = zlib.deflateRawSync(data)
  const n = Buffer.from(name)
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26)
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(0, 42)
  const local = Buffer.concat([lh, n, comp]); const central = Buffer.concat([cd, n])
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(1, 8); e.writeUInt16LE(1, 10); e.writeUInt32LE(central.length, 12); e.writeUInt32LE(local.length, 16)
  return Buffer.concat([local, central, e])
}
const makeApk = (file: string, appId: string, code: number, ver: string) => { fs.writeFileSync(file, zip('AndroidManifest.xml', axml(appId, code, ver))); return file }

test('读 apk：包名、编译号、版本名（UTF-16 和 UTF-8 字符串池都认）；不是 apk 回 undefined', () => {
  assert.deepEqual(apkInfo(makeApk(path.join(tmp, 'a.apk'), 'com.example.app', 7, '1.2.0')), { appId: 'com.example.app', build: '7', version: '1.2.0' })
  assert.equal(parseManifest(axml('cn.x.y', 3, '0.1', true))?.appId, 'cn.x.y')
  fs.writeFileSync(path.join(tmp, 'bad.apk'), 'not a zip')
  assert.equal(apkInfo(path.join(tmp, 'bad.apk')), undefined)
})

db.put('workspaces', { id: 'w1', name: '易码', repo: '' } as any)
db.put('devices', { id: 'd1', name: '手机', platform: 'android', tokenHash: 'x', enabled: true, paired: 0 } as any)
db.put('devices', { id: 'd2', name: '新手机', platform: 'android', tokenHash: 'y', enabled: true, paired: 0 } as any)
const w = db.get<any>('workspaces', 'w1')
const put = (ch: 'test' | 'prod', code: number, ver: string, appId = 'com.example.app') => packages.store(w, 'android', ch, makeApk(path.join(tmp, `in-${ch}-${code}.apk`), appId, code, ver), { name: `app-${ver}.apk`, by: '测试', note: `更新了 ${ver}` })
async function check(device: string, build: number, appId = 'com.example.app') {
  const url = new URL(`http://x/api/app/update?platform=android&appId=${appId}&build=${build}&version=x`)
  const m = match('GET', url.pathname)!
  return (await m.r.h({ req: { headers: {}, socket: {} }, res: {}, url, params: m.params, device: { id: device } } as any)) as any
}

test('存 apk 时记下包名、编译号、版本名', () => {
  const x = put('prod', 3, '1.0.3')
  assert.equal(x.appId, 'com.example.app')
  assert.equal(x.build, '3')
  assert.equal(x.version, '1.0.3')
})

test('检查更新：按设备装的编译号认测试 / 正式；有更大的才给；别的包名不算', async () => {
  put('test', 5, '1.1.0-beta')
  // 装的是正式那格的包（3）：跟正式；正式没有更大的
  assert.deepEqual(await check('d1', 3), { versionCode: 0, channel: 'prod' })
  assert.equal(db.get<any>('devices', 'd1').channel, 'prod')
  put('prod', 4, '1.0.4')
  const r = await check('d1', 3)
  assert.equal(r.versionCode, 4)
  assert.equal(r.versionName, '1.0.4')
  assert.equal(r.notes, '更新了 1.0.4')
  assert.match(r.url, /^api\/app\/update\/file\?id=/)
  // 装的是测试那格的包（5）：跟测试
  assert.equal((await check('d2', 5)).channel, 'test')
  put('test', 6, '1.1.1-beta')
  assert.equal((await check('d2', 5)).versionCode, 6)
  // 装的编译号哪格都对不上：沿用上次记的（d2 = 测试）
  assert.equal((await check('d2', 2)).channel, 'test')
  // 别的包名：不给
  assert.deepEqual(await check('d1', 1, 'com.other.app'), { versionCode: 0 })
})

test('下新版本：设备令牌能下有包名的格子，回 apk 的类型', async () => {
  const r = await check('d1', 3)
  const url = new URL(`http://x/${r.url}`)
  const m = match('GET', url.pathname)!
  const heads: Record<string, unknown>[] = []
  const res = Object.assign(new PassThrough(), { writeHead: (_: number, h: Record<string, unknown>) => heads.push(h) })
  res.resume()
  await m.r.h({ req: { headers: {}, socket: {} }, res, url, params: m.params, device: { id: 'd1' } } as any)
  await new Promise((ok) => res.on('end', ok))
  assert.equal(heads[0]['Content-Type'], 'application/vnd.android.package-archive')
  assert.match(String(heads[0]['Content-Disposition']), /^attachment/)
})
