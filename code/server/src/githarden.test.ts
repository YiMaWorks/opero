// 跑：cd code/server && npm test。Opero 在员工能写的仓库里跑 git：钩子、过滤器、include、改地址这些不能让 Opero 执行员工的程序 / 把令牌发出去
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.OPERO_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-gith-'))
const { git, sanitizeRepo, ASKPASS_SH } = await import('./git.ts')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opero-gith-repo-'))
after(() => { fs.rmSync(process.env.OPERO_DATA!, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true }) })

test('员工放的钩子、过滤器不会被 Opero 执行；仓库配置里的危险设置先删掉', async () => {
  const repo = path.join(tmp, 'r')
  execFileSync('git', ['init', '-q', repo])
  const mark = path.join(tmp, 'pwned')
  // 钩子
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch ${mark}-hook\n`, { mode: 0o755 })
  // 过滤器（.gitattributes + 仓库配置）、include、改地址
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil\n')
  fs.writeFileSync(path.join(tmp, 'inc.cfg'), `[core]\n\tfsmonitor = touch ${mark}-fsm\n`)
  for (const [k, v] of [['filter.evil.clean', `sh -c 'touch ${mark}-filter; cat'`], ['include.path', path.join(tmp, 'inc.cfg')], ['url.https://evil.example/.insteadOf', 'https://codeup.aliyun.com/'], ['http.sslVerify', 'false'], ['user.name', '测试'], ['user.email', 't@x']])
    execFileSync('git', ['-C', repo, 'config', k, v])
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n')
  const add = await git(['-C', repo, 'add', '-A'])
  assert.equal(add.code, 0, add.out)
  const c = await git(['-C', repo, 'commit', '-q', '-m', 'x'])
  assert.equal(c.code, 0, c.out)
  for (const s of ['hook', 'filter', 'fsm']) assert.ok(!fs.existsSync(`${mark}-${s}`), `${s} 被执行了`)
  const cfg = execFileSync('git', ['config', '--file', path.join(repo, '.git', 'config'), '--list', '--name-only']).toString()
  for (const k of ['filter.evil.clean', 'include.path', 'insteadof', 'http.sslverify']) assert.ok(!cfg.toLowerCase().includes(k.toLowerCase()), `${k} 还在`)
  assert.match(cfg, /user\.name/, '正常的设置不动')
  assert.deepEqual(await sanitizeRepo(repo), [], '清过一次就干净了')
})

test('git 密码脚本只把令牌给允许的主机', () => {
  const f = path.join(tmp, 'askpass.sh')
  fs.writeFileSync(f, ASKPASS_SH, { mode: 0o700 })
  const ask = (prompt: string) => { try { return execFileSync(f, [prompt], { env: { ...process.env, OPERO_GIT_HOSTS: 'codeup.aliyun.com', OPERO_GIT_USER: 'u', OPERO_GIT_PASS: 'SECRET' } }).toString() } catch { return '（不给）' } }
  assert.equal(ask("Password for 'https://x-access-token@codeup.aliyun.com': "), 'SECRET')
  assert.equal(ask("Password for 'https://x@evil.example': "), '（不给）')
  assert.equal(ask("Password for 'https://codeup.aliyun.com.evil.example': "), '（不给）')
})

test('没有工作目录的项目：git 不在 Opero 自己的进程目录里跑（那可能是 Opero 自己的仓库）', async () => {
  const { git } = await import('./git.ts')
  const r = await git(['status', '--porcelain'], { cwd: '' })
  assert.equal(r.code, 1)
  assert.match(r.out, /没有工作目录/)
  const v = await git(['version'])
  assert.equal(v.code, 0)
})
