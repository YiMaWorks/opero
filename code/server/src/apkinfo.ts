// 读 apk 的包名和编译号（package、versionCode、versionName），给 App 自动更新按包名找包用。
// 不靠 aapt2：自己部署 Opero 的人大多没装 Android SDK。apk 是 zip：找到 AndroidManifest.xml（二进制 XML，AXML），
// 读字符串池和第一个 <manifest> 元素的属性。读不出来回 undefined（那一格就不参与自动更新），不报错。
import fs from 'node:fs'
import zlib from 'node:zlib'

export interface ApkInfo { appId: string; build?: string; version?: string }

/** 从 zip 里取一个文件（只看中央目录，不整包读进内存） */
function zipEntry(file: string, want: string): Buffer | undefined {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const tailLen = Math.min(size, 65_557)
    const tail = Buffer.alloc(tailLen)
    fs.readSync(fd, tail, 0, tailLen, size - tailLen)
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (eocd < 0) return
    const count = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOff = tail.readUInt32LE(eocd + 16)
    if (cdOff + cdSize > size) return
    const cd = Buffer.alloc(cdSize)
    fs.readSync(fd, cd, 0, cdSize, cdOff)
    let p = 0
    for (let i = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) return
      const method = cd.readUInt16LE(p + 10)
      const csize = cd.readUInt32LE(p + 20)
      const nlen = cd.readUInt16LE(p + 28), xlen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32)
      const local = cd.readUInt32LE(p + 42)
      const name = cd.toString('utf8', p + 46, p + 46 + nlen)
      p += 46 + nlen + xlen + clen
      if (name !== want) continue
      const lh = Buffer.alloc(30)
      fs.readSync(fd, lh, 0, 30, local)
      if (lh.readUInt32LE(0) !== 0x04034b50) return
      const data = Buffer.alloc(csize)
      fs.readSync(fd, data, 0, csize, local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28))
      if (method === 0) return data
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: 8 * 1024 * 1024 })
      return
    }
  } finally { fs.closeSync(fd) }
}

/** 二进制 XML 的字符串池 */
function stringPool(b: Buffer, at: number): string[] {
  const count = b.readUInt32LE(at + 8)
  const flags = b.readUInt32LE(at + 16)
  const start = at + b.readUInt32LE(at + 20)
  const utf8 = (flags & 0x100) !== 0
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    let p = start + b.readUInt32LE(at + 28 + i * 4)
    if (utf8) {
      // 先是字符数、再是字节数（各 1 或 2 字节，最高位是 1 时占 2 字节）
      p += b[p] & 0x80 ? 2 : 1
      let n = b[p]
      if (n & 0x80) { n = ((n & 0x7f) << 8) | b[p + 1]; p += 2 } else p += 1
      out.push(b.toString('utf8', p, p + n))
    } else {
      let n = b.readUInt16LE(p)
      if (n & 0x8000) { n = ((n & 0x7fff) << 16) | b.readUInt16LE(p + 2); p += 4 } else p += 2
      out.push(b.toString('utf16le', p, p + n * 2))
    }
  }
  return out
}

// 属性没有名字时（混淆过的）按资源 id 认
const ATTR_ID: Record<number, string> = { 0x0101021b: 'versionCode', 0x0101021c: 'versionName' }

export function parseManifest(b: Buffer): ApkInfo | undefined {
  if (b.length < 8 || b.readUInt16LE(0) !== 0x0003) return
  let strings: string[] = []
  let resMap: number[] = []
  let p = b.readUInt16LE(2)
  while (p + 8 <= b.length) {
    const type = b.readUInt16LE(p), size = b.readUInt32LE(p + 4)
    if (size < 8) return
    if (type === 0x0001) strings = stringPool(b, p)
    else if (type === 0x0180) { resMap = []; for (let i = p + 8; i < p + size; i += 4) resMap.push(b.readUInt32LE(i)) }
    else if (type === 0x0102) {
      const ext = p + b.readUInt16LE(p + 2)
      if (strings[b.readUInt32LE(ext + 4)] !== 'manifest') return
      const attrStart = b.readUInt16LE(ext + 8), attrSize = b.readUInt16LE(ext + 10), attrCount = b.readUInt16LE(ext + 12)
      const info: Partial<ApkInfo> = {}
      for (let i = 0; i < attrCount; i++) {
        const a = ext + attrStart + i * attrSize
        const ni = b.readUInt32LE(a + 4)
        const name = strings[ni] || ATTR_ID[resMap[ni]] || ''
        const raw = b.readInt32LE(a + 8)
        const dataType = b[a + 15]
        const data = b.readUInt32LE(a + 16)
        const str = raw >= 0 ? strings[raw] : dataType === 0x03 ? strings[data] : undefined
        if (name === 'package') info.appId = str
        else if (name === 'versionCode') info.build = dataType === 0x10 || dataType === 0x11 ? String(data) : str
        else if (name === 'versionName') info.version = str ?? (dataType === 0x10 ? String(data) : undefined)
      }
      return info.appId ? (info as ApkInfo) : undefined
    }
    p += size
  }
}

/** apk 的包名、编译号、版本名；不是 apk / 读不出来回 undefined */
export function apkInfo(file: string): ApkInfo | undefined {
  if (!/\.apk$/i.test(file)) return
  try {
    const m = zipEntry(file, 'AndroidManifest.xml')
    return m ? parseManifest(m) : undefined
  } catch { return undefined }
}
