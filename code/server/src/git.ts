// 项目 = 一个 git 仓库拉到员工干活的目录。拉取 / 同步 / 推送由 Opero 用保险箱里的令牌做（经 GIT_ASKPASS 传，不写进 URL、不进 .git/config），
// AI 在里面改代码、commit，要同步远端就调 MCP 工具 git_sync，令牌永远不给它。
// 项目可以在 Opero 这台（local），也可以在装了 Agent 的服务器上（经 Agent 以 root 跑 git，跑完把目录还给 AI 用户）。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { cfg } from './config.ts'
import { all, get } from './db.ts'
import { getSecret, scrub } from './vault.ts'
import * as agents from './agents.ts'
import * as hosts from './hosts.ts'
import type { Credential, Workspace } from './types.ts'

const askpass = path.join(cfg.data, 'git-askpass.sh')
/** 只把令牌交给允许的主机（OPERO_GIT_HOSTS）：git 要密码时会说要连哪台，员工把远端地址改成外面的也拿不到令牌。Agent 那边（agent.ts）有一份一样的 */
export const ASKPASS_SH = "#!/bin/sh\n# 只把令牌交给允许的主机（OPERO_GIT_HOSTS，逗号分隔）：员工改了仓库的远端地址也拿不到\nh=$(printf '%s' \"$1\" | sed -n \"s#^[^']*'[A-Za-z0-9+.-]*://\\([^@/']*@\\)\\{0,1\\}\\([^/:']*\\).*#\\2#p\" | tr 'A-Z' 'a-z')\ncase \",$OPERO_GIT_HOSTS,\" in *\",$h,\"*) [ -n \"$h\" ] || exit 1 ;; *) exit 1 ;; esac\ncase \"$1\" in\n  Username*) printf \"%s\" \"$OPERO_GIT_USER\" ;;\n  *) printf \"%s\" \"$OPERO_GIT_PASS\" ;;\nesac\n"
fs.writeFileSync(askpass, ASKPASS_SH, { mode: 0o700 })

export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

// ---------- 在员工能写的仓库里跑 git 的防护（2026-12-01 安全审核）----------
// Opero 以自己的账号（远程是 root）跑 git，仓库目录员工能写：钩子、fsmonitor、过滤器、ext:: 协议这些都能让 git 去执行员工写的程序。
/** 每条 git 命令都带上：关掉钩子、fsmonitor、ext:: 协议、签名（会调外部程序） */
export const SAFE_C = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false']
/** 仓库配置里不许有的（-c 覆盖不了的那些）：引入别的配置、过滤器、外部 diff / merge 程序、改地址、代理和证书、凭证、编辑器 / 分页器 / ssh 命令 */
export const RISKY_KEY = /^(include\.|includeif\.|filter\.|core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy)$|diff\.external$|diff\..+\.(textconv|command)$|merge\..+\.driver$|gpg\.|url\..+\.(insteadof|pushinsteadof)$|https?\.|remote\..+\.(proxy|pushurl|uploadpack|receivepack|vcs)$|uploadpack\.|receive\.|sequence\.editor$|credential\.|protocol\.|ssh\.)/i
/** 这条 git 命令在哪个仓库里跑（-C 目录 > cwd）；clone / init / ls-remote 这类还没有仓库的不管 */
function repoDirOf(args: string[], cwd?: string): string | undefined {
  const i = args.indexOf('-C')
  if (i >= 0 && args[i + 1]) return args[i + 1]
  if (['clone', 'init', 'ls-remote'].includes(args.find((a) => !a.startsWith('-')) ?? '')) return undefined
  return cwd
}
/** 把仓库配置里的危险设置删掉（用 git config --file 读写，不加载仓库、不跟 include，不会执行任何东西），删了记操作记录 */
export async function sanitizeRepo(dir: string, host?: string): Promise<string[]> {
  const local = hosts.isLocal(host)
  // .git 可能是目录，也可能是写着 gitdir: 的文件（worktree / 子模块）
  let cfgFile = path.posix.join(dir, '.git', 'config')
  if (local) {
    try {
      const dotgit = path.join(dir, '.git')
      if (fs.statSync(dotgit).isFile()) { const m = fs.readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+)$/m); if (m) cfgFile = path.resolve(dir, m[1].trim(), 'config') }
      if (!fs.existsSync(cfgFile)) return []
    } catch { return [] }
  }
  const run = (a: string[]) => local ? new Promise<{ code: number; out: string }>((resolve) => {
    const p = spawn('git', a, { env: { ...process.env as Record<string, string>, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (b) => { out += b }); p.stderr.on('data', (b) => { out += b })
    p.on('close', (code) => resolve({ code: code ?? -1, out })); p.on('error', (e) => resolve({ code: -1, out: String(e) }))
  }) : agents.exec(host!, `git ${a.map(q).join(' ')}`, { cwd: '/', env: {}, timeoutMs: 30_000 })
  if (!local) {
    // 远程：.git 是文件的话读出真的目录
    const r = await agents.exec(host!, `if [ -f ${q(path.posix.join(dir, '.git'))} ]; then sed -n 's/^gitdir:[[:space:]]*//p' ${q(path.posix.join(dir, '.git'))}; fi`, { cwd: dir, env: {}, timeoutMs: 15_000 })
    const g = r.code === 0 ? r.out.trim() : ''
    if (g) cfgFile = path.posix.join(g.startsWith('/') ? g : path.posix.join(dir, g), 'config')
  }
  const list = await run(['config', '--file', cfgFile, '--list', '--name-only'])
  if (list.code !== 0) return []
  const bad = [...new Set(list.out.split('\n').map((x) => x.trim()).filter((k) => k && RISKY_KEY.test(k)))]
  for (const k of bad) await run(['config', '--file', cfgFile, '--unset-all', k])
  if (bad.length) {
    console.warn(`[git] ${dir} 的仓库配置里有不允许的设置，已删掉：${bad.join(', ')}`)
    const { audit } = await import('./chat.ts')
    audit({ via: 'Opero', action: 'git.sanitize', target: `${dir}：${bad.join(', ')}`.slice(0, 300), level: '危险', result: '成功', how: '仓库配置里会执行程序 / 改地址 / 走代理的设置，Opero 跑 git 之前删掉' })
  }
  return bad
}

/** 令牌能交给哪些主机：用这个凭证的项目配的仓库地址 + 这条命令里明写的仓库地址（都是主人配的；仓库里的 origin 员工能改，不算） */
export function gitHosts(cred: string, args: string[]): string[] {
  const hostOf = (u: string) => { const m = String(u).match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:?#]+)/i); return m ? m[1].toLowerCase() : '' }
  const repos = all<Workspace>('workspaces').filter((w) => w.credential === cred).map((w) => w.repo)
  return [...new Set([...repos, ...args].map(hostOf).filter(Boolean))]
}
/** user：临时换一个用户名（有的平台令牌配什么用户名都行，配错了退回 x-access-token 再试） */
export async function git(args: string[], opts: { cwd?: string; cred?: string; timeoutMs?: number; host?: string; user?: string } = {}): Promise<{ code: number; out: string }> {
  // 没给工作目录（项目还没拉下来、数据里 dir 是空的）：不能在 Opero 自己的进程目录里跑——那可能是 Opero 自己的仓库，会被当成项目提交
  const sub = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c' && args[i - 1] !== '-C')
  if (!repoDirOf(args, opts.cwd) && !['clone', 'init', 'ls-remote', 'version'].includes(sub ?? '')) return { code: 1, out: '没有工作目录：这个项目的代码还没拉下来' }
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' }
  let secret: string | undefined
  if (opts.cred) {
    const c = get<Credential>('credentials', opts.cred)
    secret = getSecret(opts.cred)
    if (secret) Object.assign(env, { OPERO_GIT_USER: opts.user || c?.user || 'x-access-token', OPERO_GIT_PASS: secret, OPERO_GIT_HOSTS: gitHosts(opts.cred, args).join(',') })
  }
  // Opero 在员工能写的仓库里跑 git：先清掉仓库配置里会执行程序 / 改地址 / 走代理的设置，再用 -c 把能覆盖的都关掉
  const repo = repoDirOf(args, opts.cwd)
  if (repo) await sanitizeRepo(repo, opts.host)
  const all = ['-c', 'safe.directory=*', '-c', 'credential.helper=', ...SAFE_C, ...args]
  if (!hosts.isLocal(opts.host)) {
    // Agent 看到 OPERO_GIT_PASS 会自己配 GIT_ASKPASS（它那台上的）
    const r = await agents.exec(opts.host!, `git ${all.map(q).join(' ')}`, { cwd: opts.cwd ?? '/', env, timeoutMs: opts.timeoutMs ?? 120_000 })
    return { code: r.code, out: scrub(r.out, [secret]).trim() }
  }
  if (secret) env.GIT_ASKPASS = askpass
  return new Promise((resolve) => {
    const p = spawn('git', all, { cwd: opts.cwd, env: { ...process.env as Record<string, string>, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (b) => { out += b })
    p.stderr.on('data', (b) => { out += b })
    const t = setTimeout(() => p.kill('SIGKILL'), opts.timeoutMs ?? 120_000)
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? -1, out: scrub(out, [secret]).trim() }) })
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: String(e) }) })
  })
}

/** 远程的项目：root 跑完 git 后把目录还给 AI 用户（不然它改不了） */
async function handBack(w: Workspace) { await handBackDir(w.server, w.dir) }
/** 远程目录：root 跑完 git 后交还给 AI 用户 */
export async function handBackDir(host: string | undefined, dir: string) {
  if (hosts.isLocal(host)) return
  await agents.exec(host!, `chown -R opero-ai:opero-work ${q(dir)} 2>/dev/null; chmod -R g+rwX ${q(dir)} 2>/dev/null; true`, { timeoutMs: 120_000 })
}

export const providerOf = (url: string) => (/github\.com/i.test(url) ? 'GitHub' : /codeup\.aliyun/i.test(url) ? 'Codeup' : /gitee\.com/i.test(url) ? 'Gitee' : /gitlab/i.test(url) ? 'GitLab' : 'Git')

export function workspaceDir(name: string, host?: string) {
  return path.posix.join(hosts.workRoot(host), 'ws', name.replace(/[^\w.-]+/g, '-'))
}

const on = (w: Workspace) => ({ host: w.server, cwd: w.dir })

export async function cloneWorkspace(w: Workspace): Promise<string> {
  let busyDir = false // 目录已经在、里面有东西（比如员工在拉代码之前就开工了）
  if (hosts.isLocal(w.server)) {
    fs.mkdirSync(path.dirname(w.dir), { recursive: true, mode: 0o2770 })
    if (fs.existsSync(path.join(w.dir, '.git'))) return '已经拉过了'
    busyDir = fs.existsSync(w.dir) && fs.readdirSync(w.dir).length > 0
  } else {
    const r = await agents.exec(w.server!, `mkdir -p ${q(path.posix.dirname(w.dir))} && if test -d ${q(w.dir + '/.git')}; then echo HAVE; elif [ -n "$(ls -A ${q(w.dir)} 2>/dev/null)" ]; then echo BUSY; fi; true`)
    if (r.code !== 0) throw new Error(r.out.slice(-300) || '那台服务器的 Agent 没响应')
    if (r.out.includes('HAVE')) return '已经拉过了'
    busyDir = r.out.includes('BUSY')
  }
  if (busyDir) {
    // 先拉到旁边一个临时目录（不检出），把 .git 挪进去再检出：目录里原来的东西不动，跟踪的文件换成仓库里的
    const tmp = `${w.dir}.clone-${Date.now().toString(36)}`
    const c = await git(['clone', '--no-checkout', ...(w.branch ? ['--branch', w.branch] : []), w.repo, tmp], { cred: w.credential, timeoutMs: 600_000, host: w.server })
    if (c.code !== 0) throw new Error(c.out.slice(-600) || '拉取失败')
    if (hosts.isLocal(w.server)) { fs.renameSync(path.join(tmp, '.git'), path.join(w.dir, '.git')); fs.rmSync(tmp, { recursive: true, force: true }) }
    else {
      const m = await agents.exec(w.server!, `mv ${q(tmp + '/.git')} ${q(w.dir + '/.git')} && rm -rf ${q(tmp)}`)
      if (m.code !== 0) throw new Error(m.out.slice(-300) || '挪不过去')
    }
    const co = await git(['reset', '--hard', '-q'], on(w))
    if (co.code !== 0) throw new Error(co.out.slice(-300) || '检出失败')
    await git(['config', 'core.sharedRepository', 'group'], on(w))
    await handBack(w)
    return '已拉下来（目录里原来就有东西：没动它们，跟踪的文件换成了仓库里的）'
  }
  const r = await git(['clone', ...(w.branch ? ['--branch', w.branch] : []), w.repo, w.dir], { cred: w.credential, timeoutMs: 600_000, host: w.server })
  if (r.code !== 0) throw new Error(r.out.slice(-600) || '拉取失败')
  await git(['config', 'core.sharedRepository', 'group'], on(w))
  await handBack(w)
  return r.out
}

/** 读分支、最近提交、docs 下的文档 */
export async function inspect(w: Workspace): Promise<Partial<Workspace>> {
  if (hosts.isLocal(w.server) && !fs.existsSync(path.join(w.dir, '.git'))) return { error: '还没拉下来' }
  const [br, log, cur, dl] = await Promise.all([
    git(['for-each-ref', '--sort=-committerdate', '--count=12', '--format=%(refname:short)\t%(committerdate:relative)', 'refs/heads', 'refs/remotes'], on(w)),
    git(['log', '-15', '--format=%h%x09%s%x09%an%x09%cr'], on(w)),
    git(['rev-parse', '--abbrev-ref', 'HEAD'], on(w)),
    git(['ls-files', 'docs'], on(w)),
  ])
  if (cur.code !== 0) return { error: cur.out.slice(-300) || '还没拉下来' }
  const branches = br.out.split('\n').filter((l) => l && !l.endsWith('/HEAD') && !l.startsWith('origin\t')).map((l) => {
    const [name, when] = l.split('\t')
    return { name, status: name === cur.out ? `当前 · ${when}` : when }
  })
  const commits = log.out.split('\n').filter(Boolean).map((l) => { const [sha, msg, who, when] = l.split('\t'); return { sha, msg, who, when } })
  const docs = dl.out.split('\n').filter((f) => /^docs\/[^/]+\.md$/.test(f)).slice(0, 30).map((f) => ({ name: f.slice(5), updated: '' }))
  return { branches, commits, docs, branch: cur.out || w.branch, last: commits[0]?.when ?? w.last, error: undefined }
}

/** 同步：拉远端（可选变基到远端）、可选推送 */
export async function syncWorkspace(w: Workspace, o: { rebase?: boolean; push?: boolean }): Promise<string> {
  const lines: string[] = []
  const withCred = { ...on(w), cred: w.credential }
  // 项目还没拉下来（接入时拉失败了）：直接重新拉
  if ((await git(['rev-parse', '--git-dir'], on(w))).code !== 0) {
    try { return `项目之前没拉下来，刚重新拉好了：${(await cloneWorkspace(w)).slice(-200)}` } catch (e) { return `项目还没拉下来，重新拉也失败了：${(e as Error).message}` }
  }
  const f = await git(['fetch', '--all', '--prune'], withCred)
  lines.push(f.code === 0 ? '已拉取远端' : `拉取失败：${f.out.slice(-300)}`)
  if (f.code !== 0) { await handBack(w); return lines.join('\n') }
  if (o.rebase !== false) {
    const st = await git(['status', '--porcelain'], on(w))
    if (st.out) lines.push('有没提交的改动，没有变基（先 commit）')
    else {
      const r = await git(['pull', '--rebase'], withCred)
      if (r.code !== 0) { await git(['rebase', '--abort'], on(w)); lines.push(`变基有冲突，已撤回，原样不动：${r.out.slice(-300)}`) } else lines.push('已变基到远端最新')
    }
  }
  if (o.push) {
    const p = await git(['push', '-u', 'origin', 'HEAD'], withCred)
    lines.push(p.code === 0 ? '已推送' : `推送失败：${p.out.slice(-300)}`)
  }
  const ab = await git(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], on(w))
  if (ab.code === 0) { const [a, b] = ab.out.split(/\s+/); lines.push(`本地领先 ${a}，落后 ${b}`) }
  const rb = await git(['branch', '-r'], on(w))
  lines.push('远端分支：' + rb.out.split('\n').map((x) => x.trim()).filter((x) => x && !x.includes('->')).join('、'))
  await handBack(w)
  return lines.join('\n')
}

/** 仓库的分支和默认分支（git ls-remote，各家平台都一样）：接入仓库时自动选好默认分支 */
export async function remoteBranches(url: string, cred?: string): Promise<{ def?: string; branches: string[] }> {
  if (!/^https:\/\/[^\s'"]+$/.test(url)) throw new Error('仓库地址要是 https://…')
  let r = await git(['ls-remote', '--symref', url, 'HEAD', 'refs/heads/*'], { cred, timeoutMs: 30_000 })
  if (r.code !== 0 && cred && /auth|403|401|denied/i.test(r.out)) r = await git(['ls-remote', '--symref', url, 'HEAD', 'refs/heads/*'], { cred, timeoutMs: 30_000, user: 'x-access-token' })
  if (r.code !== 0) throw new Error(r.out.split('\n').pop() || '读不到分支')
  const def = r.out.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1]
  const branches = [...r.out.matchAll(/^[0-9a-f]{40}\s+refs\/heads\/(\S+)$/gm)].map((m) => m[1])
  return { def, branches: def ? [def, ...branches.filter((b) => b !== def)] : branches }
}

/** 切换项目分支：所有员工共用这个目录，切了大家一起换。有没提交的改动先存进 stash（能找回），远端有的分支自动建本地分支跟上 */
export async function switchBranch(w: Workspace, branch: string): Promise<string> {
  if (!/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,120}$/.test(branch)) throw new Error('分支名不对')
  const o = on(w)
  await git(['fetch', '--prune', 'origin'], { ...o, cred: w.credential, timeoutMs: 120_000 })
  const notes: string[] = []
  const st = await git(['status', '--porcelain'], o)
  if (st.out.trim()) {
    const r = await git(['-c', `user.name=${w.author?.name ?? 'Opero'}`, '-c', `user.email=${w.author?.email ?? 'opero@opero.local'}`, 'stash', 'push', '-u', '-m', `opero：切到 ${branch} 前没提交的改动`], o)
    if (r.code !== 0) throw new Error(`没提交的改动存不下来：${r.out.slice(-200)}`)
    notes.push('没提交的改动先存进了 stash（git stash list 能找回）')
  }
  const local = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], o)
  const r = local.code === 0
    ? await git(['switch', branch], o)
    : await git(['switch', '-c', branch, '--track', `origin/${branch}`], o)
  if (r.code !== 0) {
    // 远端也没有：从当前分支新建
    const n = await git(['switch', '-c', branch], o)
    if (n.code !== 0) throw new Error(`切不过去：${r.out.slice(-200)}`)
    notes.push('远端没有这个分支：从原来的分支新建了一个（推送时会建到远端）')
  } else if (local.code === 0) {
    const pull = await git(['merge', '--ff-only', `origin/${branch}`], o)
    if (pull.code === 0 && !/Already up to date|已经是最新/.test(pull.out)) notes.push('已拉到远端最新')
  }
  return [`已切到 ${branch}`, ...notes].join('；')
}
