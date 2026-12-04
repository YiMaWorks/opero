// 跑：cd code/server && npm test。项目日志扫描：认级别、合并堆栈、指纹、规则 / 排除，真的在本机文件上读新增、轮转、记进问题清单
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-logwatch-'))
const { all, put } = await import('./db.ts')
const lw = await import('./logwatch.ts')
after(() => fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }))

const W = (x: Partial<import('./types.ts').LogWatch> = {}) => ({ ...lw.defaultWatch(), on: true, ...x })

test('认级别：行首级别 / JSON level；正文里碰巧有 critical 不算严重；关键词最多算错误', () => {
  assert.equal(lw.levelOf('2026-12-03 10:00:01 ERROR [main] 支付回调失败'), 'high')
  assert.equal(lw.levelOf('2026-12-03 10:00:01 [FATAL] out of memory'), 'critical')
  assert.equal(lw.levelOf('{"level":"error","msg":"db down"}'), 'high')
  assert.equal(lw.levelOf('{"level":50,"msg":"x"}'), 'high')
  assert.equal(lw.levelOf('2026-12-03 10:00:01 INFO user said the bug is critical'), null)
  assert.equal(lw.levelOf('2026-12-03 10:00:01 INFO handled'), null)
  assert.equal(lw.levelOf('java.lang.NullPointerException: x\n\tat a.b(C.java:1)'), 'high')
})

test('堆栈合成一条；同一个错误换了编号 / 时间 / IP 还是一个指纹', () => {
  const text = [
    '2026-12-03 10:00:01 ERROR order 12345 failed from 10.0.0.1: "timeout"',
    'java.lang.RuntimeException: boom',
    '\tat com.shop.Pay.call(Pay.java:42)',
    '\tat com.shop.Api.run(Api.java:7)',
    '2026-12-03 10:00:09 ERROR order 67890 failed from 10.0.0.2: "refused"',
    '2026-12-03 10:00:10 INFO ok',
  ].join('\n')
  assert.equal(lw.records(text).length, 3)
  const hits = lw.scanText(text, W())
  assert.equal(hits.length, 1)
  assert.equal(hits[0].count, 2)
  assert.match(hits[0].sample, /Pay\.java:42/)
  assert.doesNotMatch(hits[0].title, /^2026/)
})

test('登记的规则按它的等级（关掉默认的也认）；排除词、以后不管的不算', () => {
  const text = '2026-12-03 10:00:01 WARN 库存不足 sku=1\n2026-12-03 10:00:02 WARN 库存不足 sku=2 测试单\n2026-12-03 10:00:03 ERROR 连接池满了'
  const rules = [{ id: 'r1', name: '库存不足', match: '库存不足', level: 'critical' as const, exclude: '测试单', on: true }]
  const hits = lw.scanText(text, W({ rules, levelRule: false }))
  assert.deepEqual(hits.map((h) => [h.rule, h.level, h.count]), [['库存不足', 'critical', 1]])
  assert.equal(lw.scanText(text, W({ ignores: ['连接池'] })).length, 0)
  // 「不管」存的是去掉编号后的第一行：编号变了也认得出
  const norm = lw.normalize('ERROR 下单失败 order=1001 user=42').toLowerCase()
  assert.equal(lw.scanText('2026-12-03 10:00:01 ERROR 下单失败 order=9999 user=7', W({ ignores: [norm] })).length, 0)
  assert.equal(lw.scanText('x /api/v2 timeout', W({ levelRule: false, rules: [{ id: 'r', name: 're', match: '/api\\/v\\d+ timeout/', level: 'high', on: true }] })).length, 1)
})

test('只用 SSH 的（每分钟读）：第一次从末尾开始、之后只读新增；轮转后从头读；新文件从头读；记进问题清单并合并次数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-logs-'))
  const f = path.join(dir, 'app.log')
  fs.writeFileSync(f, '2026-12-03 09:00:00 ERROR 旧的不翻\n')
  put('servers', { id: 'local', name: '本机', ip: '127.0.0.1', port: 22, user: '', credential: '', env: '生产', os: '', agent: 'SSH', online: true, cpu: 0, mem: 0, disk: 0, services: [], logs: [] } as any)
  const l = { id: 'lg1', server: 'local', kind: 'dir' as const, path: dir, env: '生产' as const }
  const ws: any = { id: 'w1', name: '商城', provider: '', repo: '', branch: 'main', host: 'local', dir: '', last: '', employees: [], branches: [], commits: [], docs: [], logWatch: W({ logs: [l] }) }
  put('workspaces', ws)
  const poll = () => lw._test.pollLog(ws, ws.logWatch, l)
  await poll()
  assert.equal(all<any>('issues').length, 0, '第一次只记位置')
  fs.appendFileSync(f, '2026-12-03 10:00:01 ERROR 支付回调签名失败 order=1\n2026-12-03 10:00:02 ERROR 支付回调签名失败 order=2\n2026-12-03 10:00:03 INFO fine\n')
  await poll()
  let list = all<any>('issues')
  assert.equal(list.length, 1)
  assert.equal(list[0].count, 2)
  assert.equal(list[0].reporter, 'logwatch')
  await poll()
  assert.equal(all<any>('issues')[0].count, 2, '没有新内容不重复算')
  fs.renameSync(f, f + '.1')
  fs.writeFileSync(f, '2026-12-03 11:00:00 ERROR 支付回调签名失败 order=3\n')
  await poll()
  assert.equal(all<any>('issues')[0].count, 3)
  fs.mkdirSync(path.join(dir, 'logs'))
  fs.writeFileSync(path.join(dir, 'logs', 'app-2.log'), '2026-12-03 11:00:00 FATAL 进程挂了\n')
  await poll()
  assert.ok(all<any>('issues').some((i) => i.severity === 'high' && /进程挂了/.test(i.title)), '下一层目录的新文件也从头读')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('实时读的报上来（Agent / Opero 自己）：只认配在那台上的日志，记进问题清单、记状态', async () => {
  put('servers', { id: 'sv-a', name: '生产机', ip: '', port: 22, user: '', credential: '', env: '生产', os: '', agent: 'Agent', via: 'agent', agentVersion: '0.49.0', online: true, cpu: 0, mem: 0, disk: 0, services: [], logs: [] } as any)
  const l = { id: 'lg-a', server: 'sv-a', kind: 'file' as const, path: '/var/log/shop/app.log', env: '生产' as const }
  put('workspaces', { id: 'w2', name: '订单', logWatch: W({ logs: [l] }) } as any)
  assert.equal(lw.modeOf({ id: 'sv-a', via: 'agent', agentVersion: '0.49.0' } as any), 'agent')
  assert.equal(lw.modeOf({ id: 'sv-a', via: 'agent', agentVersion: '0.48.0' } as any), 'poll', '旧 Agent 先照每分钟读')
  assert.equal(lw.modeOf({ id: 'local' } as any), 'local')
  const hit = { log: 'lg-a', fp: 'abc', title: 'ERROR 下单失败', level: 'high', sample: 'ERROR 下单失败', count: 3 }
  lw.ingest('other-server', { hits: [hit as any], states: {} })
  assert.equal(all<any>('issues').filter((i) => i.workspace === 'w2').length, 0, '别的服务器报的不认')
  lw.ingest('sv-a', { hits: [hit as any], states: { 'lg-a': { scanned: Date.now(), hits: 3 } } })
  const mine = all<any>('issues').filter((i) => i.workspace === 'w2')
  assert.equal(mine.length, 1)
  assert.equal(mine[0].count, 3)
  assert.equal(lw.stateOf('lg-a')?.mode, 'agent')
})

test('检查日志配置：路径要绝对路径、服务名 / 容器名不能带奇怪的字', () => {
  assert.equal(lw.checkLog({ server: 'local', kind: 'file', path: '/var/log/app/*.log' }), undefined)
  assert.ok(lw.checkLog({ server: 'local', kind: 'file', path: 'relative.log' }))
  assert.ok(lw.checkLog({ server: 'local', kind: 'file', path: '/var/log/$(id).log' }))
  assert.ok(lw.checkLog({ server: 'local', kind: 'service', path: 'a; rm -rf /' }))
  assert.equal(lw.checkLog({ server: 'local', kind: 'docker', path: 'shop-api' }), undefined)
})

test('发布目标里知道的日志：部署目录、发完重启的服务；环境照目标；存安装包的、已经加了的不给', () => {
  put('servers', { id: 'prod1', name: '生产机', env: '生产', ip: '', port: 22, user: '', credential: '', os: '', agent: 'SSH', online: true, cpu: 0, mem: 0, disk: 0, services: [], logs: [] } as any)
  put('servers', { id: 'test1', name: '测试机', env: '测试', ip: '', port: 22, user: '', credential: '', os: '', agent: 'SSH', online: true, cpu: 0, mem: 0, disk: 0, services: [], logs: [] } as any)
  const w: any = {
    id: 'w9', name: '商城', builds: [{ id: 'b1', name: '后台', kind: 'node', service: 'shop-api' }],
    deploys: [
      { id: 'd1', name: '生产', servers: ['prod1'], dir: '/data/shop/' },
      { id: 'd2', name: '测试', servers: ['test1'], dir: '/data/shop-test' },
      { id: 'd3', name: '安卓测试包', servers: [], package: { platform: 'android', channel: 'test' } },
    ],
    logWatch: W({ logs: [{ id: 'x', server: 'prod1', kind: 'dir', path: '/data/shop', env: '生产' }] }),
  }
  const s = lw.suggest(w)
  assert.deepEqual(s.map((x) => [x.server, x.kind, x.path, x.env]), [
    ['prod1', 'service', 'shop-api.service', '生产'],
    ['test1', 'service', 'shop-api.service', '测试'],
    ['test1', 'dir', '/data/shop-test', '测试'],
  ])
})
