// 跑：cd code/server && npm test。网页自己报的错进问题清单：同一个错合并计数（不同版本的打包文件名也算一个），带上报错栈
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-clerr-'))
const db = await import('./db.ts')
await import('./api.ts')
const { match } = await import('./http.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

async function post(body: Record<string, unknown>) {
  const url = new URL('http://x/api/client-errors')
  const m = match('POST', url.pathname)!
  return (await m.r.h({ req: { headers: {}, socket: {} }, res: {}, url, params: m.params, body } as any)) as any
}

test('渲染出错进问题清单；同一处再报合并；带报错栈和组件栈', async () => {
  const a = await post({ kind: 'render', message: "Cannot read properties of undefined (reading 'url')", stack: "TypeError: Cannot read properties of undefined (reading 'url')\n    at FileBubble (https://x/assets/index-AbC123xY.js:12:345)", componentStack: '\n    at FileBubble\n    at MessageView\n    at Chat', web: '0.59.1', url: '/#/chat/s1', ua: 'Chrome' })
  assert.match(db.get<any>('issues', a.id).sample, /组件栈/)
  const b = await post({ kind: 'render', message: "Cannot read properties of undefined (reading 'url')", stack: "TypeError: Cannot read properties of undefined (reading 'url')\n    at FileBubble (https://x/assets/index-ZzZ999qq.js:12:999)", web: '0.59.2' })
  assert.equal(a.id, b.id, '不同版本、同一处代码算一个')
  const i = db.get<any>('issues', a.id)
  assert.equal(i.count, 2)
  assert.equal(i.reporter, 'web')
  assert.match(i.title, /^网页渲染出错：/)
  assert.match(i.sample, /FileBubble/)
  const c = await post({ kind: 'blank', message: '页面空白（#root 里什么都没有）', recent: ['render: x'] })
  assert.notEqual(c.id, a.id)
  assert.match(db.get<any>('issues', c.id).sample, /空白之前的报错/)
  await assert.rejects(post({ kind: 'render', message: '' }))
})
