// 跑：cd code/server && npm test。收件箱 IMAP：连上以后 socket 超时会异步 emit('error')，必须有人接，不然整个 Opero 进程被打死（问题清单「收件箱 IMAP 连接超时没接住 error」）
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-inbox-'))
const { imapConnect } = await import('./inbox.ts')
const egress = await import('./egress.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

class FakeImap extends EventEmitter { async connect() {} }

test('连上以后异步出的 error 有人接：不抛、不打死进程；网络错误记进「最近连不上的」', async () => {
  const bare = new FakeImap()
  assert.throws(() => bare.emit('error', new Error('x')), '没监听时 emit error 会抛（就是以前崩溃的原因）')
  const client = new FakeImap()
  await imapConnect(client as any, { id: 'ch1', name: '工作邮箱', imapHost: 'imap.example.com', imapPort: 993 } as any)
  assert.doesNotThrow(() => client.emit('error', Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' })))
  assert.ok(egress.failures().some((f) => f.host === 'imap.example.com' && /收件箱/.test(f.what)))
})
