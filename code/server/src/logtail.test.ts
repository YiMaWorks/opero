// 跑：cd code/server && npm test。实时读日志（Agent 和 Opero 自己用的 Tailer）：从末尾开始、只读新增、轮转、新问题马上报、次数每分钟报、存盘接着读
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Tailer, expand, type TailOut } from './logtail.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-tail-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))
const rules = { levelRule: true, rules: [], ignores: [] }

test('通配：目录 = 里面和下一层的 *.log；文件名里的 *', () => {
  fs.mkdirSync(path.join(dir, 'g', 'logs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'g', 'a.log'), '')
  fs.writeFileSync(path.join(dir, 'g', 'logs', 'b.log'), '')
  fs.writeFileSync(path.join(dir, 'g', 'c.txt'), '')
  assert.deepEqual(expand({ kind: 'dir', path: path.join(dir, 'g') }).map((f) => path.relative(dir, f)).sort(), ['g/a.log', 'g/logs/b.log'])
  assert.deepEqual(expand({ kind: 'file', path: path.join(dir, 'g', '*.txt') }).map((f) => path.basename(f)), ['c.txt'])
})

test('从末尾开始、只读新增；新问题马上报，同一个再来攒着每分钟报次数；轮转从头读；重启接着读', async () => {
  const f = path.join(dir, 'app.log')
  fs.writeFileSync(f, '2026-12-03 09:00:00 ERROR 旧的\n')
  const sent: TailOut[] = []
  const state = path.join(dir, 'pos.json')
  let t = new Tailer(state, (o) => { sent.push(o) })
  t.configure([{ id: 'l1', kind: 'file', path: f, ...rules }])
  t.stop()
  let now = 1_000_000
  await t.tick(now)
  assert.equal(sent.flatMap((o) => o.hits).length, 0, '旧的不翻')
  fs.appendFileSync(f, '2026-12-03 10:00:00 ERROR 下单失败 order=1\n')
  await t.tick(now += 2000)
  assert.deepEqual(sent.flatMap((o) => o.hits).map((h) => [h.log, h.count]), [['l1', 1]], '新的马上报')
  fs.appendFileSync(f, '2026-12-03 10:00:05 ERROR 下单失败 order=2\n2026-12-03 10:00:06 ERROR 下单失败 order=3\n')
  sent.length = 0
  await t.tick(now += 2000)
  assert.equal(sent.flatMap((o) => o.hits).length, 0, '同一个 5 分钟内再来：先攒着')
  await t.tick(now += 61_000)
  assert.deepEqual(sent.flatMap((o) => o.hits).map((h) => h.count), [2], '每分钟报一次次数')
  // 轮转：新文件从头读
  fs.renameSync(f, f + '.1')
  fs.writeFileSync(f, '2026-12-03 11:00:00 FATAL 进程挂了\n')
  sent.length = 0
  await t.tick(now += 16_000)
  assert.ok(sent.flatMap((o) => o.hits).some((h) => h.level === 'critical'))
  // 重启（新的 Tailer 读存的位置）：停的时候写进去的接着读
  t.stop()
  fs.appendFileSync(f, '2026-12-03 11:05:00 ERROR 重启的时候写的\n')
  sent.length = 0
  t = new Tailer(state, (o) => { sent.push(o) })
  t.configure([{ id: 'l1', kind: 'file', path: f, ...rules }])
  t.stop()
  await t.tick(now += 2000)
  assert.ok(sent.flatMap((o) => o.hits).some((h) => /重启的时候写的/.test(h.title)))
  assert.ok(sent.at(-1)!.states.l1.scanned)
})

test('服务 / 容器：记下 journald 游标、docker 时间；重启后从那里接着读（中间写的补上、读过的不重复）', async () => {
  const fake = (name: string, out: string) => {
    const f = path.join(dir, name)
    fs.writeFileSync(f, `#!/bin/sh\necho "$@" >> ${f}.args\ncat ${out}\nsleep 30\n`, { mode: 0o755 })
    return f
  }
  const jout = path.join(dir, 'journal.out')
  const dout = path.join(dir, 'docker.out')
  const line = (c: string, msg: string) => JSON.stringify({ __CURSOR: c, __REALTIME_TIMESTAMP: '1796290000000000', SYSLOG_IDENTIFIER: 'shop', MESSAGE: msg })
  fs.writeFileSync(jout, [line('c1', 'INFO ok'), line('c2', 'ERROR 下单失败 order=1')].join('\n') + '\n')
  fs.writeFileSync(dout, '2026-12-03T10:00:00.1Z ERROR 连不上 redis\n2026-12-03T10:00:01Z INFO ok\n')
  const bins = { journalctl: fake('journalctl', jout), docker: fake('docker', dout) }
  const state = path.join(dir, 'proc.json')
  const logs = [{ id: 's1', kind: 'service' as const, path: 'shop.service', ...rules }, { id: 'd1', kind: 'docker' as const, path: 'shop-api', ...rules }]
  const sent: TailOut[] = []
  let t = new Tailer(state, (o) => { sent.push(o) }, bins)
  t.configure(logs); t.stop()
  let now = 5_000_000
  await t.tick(now)
  await new Promise((r) => setTimeout(r, 400))
  await t.tick(now += 2000)
  assert.ok(fs.readFileSync(bins.journalctl + '.args', 'utf8').includes('-n 0'), '第一次从现在开始')
  assert.ok(sent.flatMap((o) => o.hits).some((h) => h.log === 's1' && /下单失败/.test(h.title)))
  assert.ok(sent.flatMap((o) => o.hits).some((h) => h.log === 'd1' && /redis/.test(h.title)))
  t.stop()
  // 重启：journalctl 带上游标、docker 带上时间；docker 重放的那一刻（--since 含那一刻）不再算
  fs.writeFileSync(jout, line('c3', 'ERROR 重启中间写的') + '\n')
  fs.writeFileSync(dout, '2026-12-03T10:00:01Z INFO ok\n2026-12-03T10:00:02.5Z ERROR 重启中间写的容器日志\n')
  sent.length = 0
  t = new Tailer(state, (o) => { sent.push(o) }, bins)
  t.resume(); t.stop()
  await t.tick(now += 2000)
  await new Promise((r) => setTimeout(r, 400))
  await t.tick(now += 61_000)
  t.stop()
  const args = fs.readFileSync(bins.journalctl + '.args', 'utf8').trim().split('\n')
  assert.match(args.at(-1)!, /--after-cursor c2/)
  assert.match(fs.readFileSync(bins.docker + '.args', 'utf8').trim().split('\n').at(-1)!, /--since 2026-12-03T10:00:01Z/)
  const hits = sent.flatMap((o) => o.hits)
  assert.ok(hits.some((h) => /重启中间写的$/.test(h.title)))
  assert.ok(hits.some((h) => /容器日志/.test(h.title)))
  assert.equal(hits.filter((h) => /redis/.test(h.title)).length, 0, '读过的不重复')
})
