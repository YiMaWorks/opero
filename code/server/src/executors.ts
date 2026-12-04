// AI 执行器的「傻瓜式」安装和登录：网页上点按钮，这里替用户在服务器上做。
//   安装：以 AI 用户跑官方安装脚本（curl https://claude.ai/install.sh | bash），不行再用 npm（国内镜像）装；Codex 用 npm 装。
//   登录（Claude 订阅）：以 AI 用户跑 `claude setup-token`。它是全屏终端界面，输出不是终端时什么都不打，所以用 util-linux 的
//     script 给它一个伪终端，再用下面的小终端模拟器还原屏幕找登录网址和 token；网页把网址给用户，用户在浏览器里批准后把授权码贴回来，
//     这里写进它的输入；拿到 token 先跑一次最小请求验证，再加密存进保险箱。token 不落文件、不进日志。
//   登录（Codex 的 ChatGPT 订阅）：以 AI 用户跑 `codex login --device-auth`（设备码：网页上显示网址和一次性码，任何设备上打开网址、登录 ChatGPT、
//     输入码就行，不用回调服务器）。CODEX_HOME 指到这个账号自己的目录（~/.opero/codex/<账号>），登录完把 auth.json 读回来加密存进保险箱。
// 同一时间只做一件事（一个 job），网页每秒问一次进度。
import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { get, kvSet, put, uid } from './db.ts'
import { emit } from './bus.ts'
import { audit } from './chat.ts'
import { getSecret, setSecret } from './vault.ts'
import { cfg } from './config.ts'
import * as runner from './runner.ts'
import * as hosts from './hosts.ts'
import type { Credential } from './types.ts'

export interface Job {
  id: string
  type: 'install' | 'login'
  executor: runner.ExecKind
  /** 在哪台机器上装 / 登录（local 或装了 Agent 的服务器） */
  host: string
  /** 登录界面现在显示的最后几行（令牌打码），卡住时给人看 */
  screen?: string
  /** waitCode：等贴 Claude 的授权码；waitDevice：等你在浏览器里输入 Codex 的设备码（userCode） */
  state: 'running' | 'waitCode' | 'waitDevice' | 'verifying' | 'ok' | 'fail'
  log: string
  url?: string
  /** Codex 设备码登录：要在 url 那页输入的一次性码 */
  userCode?: string
  message?: string
  started: number
  /** 授权码交上去的时间 */
  codeAt?: number
}

let job: Job | null = null
let proc: ChildProcess | null = null

export const currentJob = () => job

function log(t: string) {
  if (!job) return
  job.log = (job.log + t).slice(-6000)
}
function done(state: 'ok' | 'fail', message: string) {
  if (!job) return
  job.state = state
  job.message = message
  proc = null
}

/** 以 AI 用户跑一段 shell，输出进 job 日志 */
function sh(host: string, script: string, env: Record<string, string> = {}, timeoutMs = 8 * 60_000): Promise<number> {
  return new Promise((resolve) => {
    const p = hosts.spawnAiOn(host, 'bash', ['-c', script], env, hosts.workRoot(host))
    proc = p
    p.stdin!.on('error', () => {})
    p.stdin!.end()
    const add = (b: Buffer) => log(b.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n'))
    p.stdout!.on('data', add)
    p.stderr!.on('data', add)
    const t = setTimeout(() => hosts.killTree(p), timeoutMs)
    p.on('close', (code) => { clearTimeout(t); resolve(code ?? -1) })
    p.on('error', (e) => { log(`\n${e.message}\n`); clearTimeout(t); resolve(-1) })
  })
}

// ---------- 安装 ----------
const CLAUDE_OFFICIAL = 'curl -fsSL https://claude.ai/install.sh | bash'
// 官方脚本没装完 / 以前装坏了，会在 ~/.local/bin 留一个跑不起来的 claude（npm 不肯覆盖：EEXIST）：跑不起来的先挪开再装
const NPM = (pkg: string, bin: string, reg = '') => `command -v npm >/dev/null || { echo "没有 npm"; exit 1; }
f="$HOME/.local/bin/${bin}"
if [ -e "$f" ] || [ -L "$f" ]; then
  if "$f" --version >/dev/null 2>&1; then echo "$f 已经能用"; exit 0; fi
  echo "$f 跑不起来（上次没装完），挪到 $f.broken 再装"; mv -f "$f" "$f.broken"
fi
npm install -g ${pkg} --prefix "$HOME/.local" --no-fund --no-audit${reg ? ` --registry ${reg}` : ''}`
const MIRROR = 'https://registry.npmmirror.com'

export function startInstall(executor: runner.ExecKind, host = hosts.LOCAL): Job {
  if (job && (job.state === 'running' || job.state === 'waitCode' || job.state === 'waitDevice' || job.state === 'verifying')) throw new Error('正在做另一件事，等它做完')
  job = { id: uid('j'), type: 'install', executor, host, state: 'running', log: '', started: Date.now() }
  // 国产的（Qwen Code、CodeBuddy Code、Kimi Code、Qoder CLI、MiniMax Code）先走国内镜像
  const steps = executor === 'claude'
    ? [['用官方安装脚本装 Claude Code', CLAUDE_OFFICIAL], ['官方脚本没成功，改用 npm 装', NPM('@anthropic-ai/claude-code', 'claude')], ['再试国内镜像', NPM('@anthropic-ai/claude-code', 'claude', MIRROR)]]
    : executor === 'qwen'
      ? [['用 npm 装 Qwen Code（国内镜像）', NPM('@qwen-code/qwen-code', 'qwen', MIRROR)], ['再试官方源', NPM('@qwen-code/qwen-code', 'qwen')]]
      : executor === 'codebuddy'
        ? [['用 npm 装 CodeBuddy Code（国内镜像）', NPM('@tencent-ai/codebuddy-code', 'codebuddy', MIRROR)], ['再试官方源', NPM('@tencent-ai/codebuddy-code', 'codebuddy')]]
      : executor === 'kimi'
        ? [['用 npm 装 Kimi Code（国内镜像）', NPM('@moonshot-ai/kimi-code', 'kimi', MIRROR)], ['再试官方源', NPM('@moonshot-ai/kimi-code', 'kimi')]]
      : executor === 'qoder'
        ? [['用 npm 装 Qoder CLI 国内版（国内镜像）', NPM('@qodercn-ai/qoderclicn', 'qodercn', MIRROR)], ['再试官方源', NPM('@qodercn-ai/qoderclicn', 'qodercn')]]
      : executor === 'minimax'
        ? [['用 npm 装 MiniMax Code（国内镜像）', NPM('@minimax-ai/code', 'mcode', MIRROR)], ['再试官方源', NPM('@minimax-ai/code', 'mcode')]]
        : [['用 npm 装 Codex', NPM('@openai/codex', 'codex')], ['再试国内镜像', NPM('@openai/codex', 'codex', MIRROR)]]
  const bin = hosts.execBin(executor, host)
  ;(async () => {
    for (const [title, script] of steps) {
      log(`\n▶ ${title}\n`)
      const code = await sh(host, script, runner.egressEnv(executor, host))
      // 退出码不是 0 也看一眼：官方脚本有时装好了、最后一步报错
      const v = await hosts.runAiOn(host, bin, ['--version'], { timeoutMs: 20_000 })
      if (v.code === 0) {
        log(`\n✓ 装好了：${v.out.split('\n').pop()}\n`)
        audit({ via: '—', action: 'ai.install', target: runner.EXEC_NAMES[executor], level: '写', result: '成功', how: '网页一键安装' })
        return done('ok', v.out.split('\n').pop() ?? '')
      }
      if (code === 0) log(`\n装完了但找不到命令：${v.out.slice(-300)}\n`)
    }
    done('fail', '没装上：看上面的日志。常见原因是服务器连不上外网，可以让运维帮忙按 INSTALL.md 手动装')
  })()
  return job
}

// ---------- Claude 订阅登录（claude setup-token） ----------
const OSC8 = /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b\s]+)(?:\x07|\x1b\\)/
const URL_RE = /https:\/\/(claude\.ai|claude\.com|console\.anthropic\.com)\/[^\s"'<>]+/
const TOKEN_RE = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{40,}/
/** 贴进来的像不像一个令牌（不管什么开头）：一整串、够长、没有空格；带 # 的是浏览器给的一次性授权码 */
const looksToken = (v: string) => v.length >= 40 && v.length <= 600 && /^[A-Za-z0-9_\-.~+/=]+$/.test(v)
// 授权码贴回去以后屏幕上出现这些就算失败（措辞以后可能变：宽一点）
const ERR_RE = /(OAuth error|Login failed|Authentication failed|Invalid (authorization )?code|invalid_grant|expired|Error:|failed)/i
// 界面没收下这串码、还在等重新输入（比如贴的不是完整授权码）：回到「贴授权码」，不算失败
const RETRY_RE = /(doesn't look like|does not look like|full code|Copy all of it)/i

export function startLogin(host = hosts.LOCAL): Job {
  if (job && (job.state === 'running' || job.state === 'waitCode' || job.state === 'waitDevice' || job.state === 'verifying')) throw new Error('正在做另一件事，等它做完')
  job = { id: uid('j'), type: 'login', executor: 'claude', host, state: 'running', log: '', started: Date.now() }
  const j = job
  const vt = new Screen(60, 500)
  let raw = ''
  let token = ''
  let tokenShort = '' // 没接下一行的那个（接错了时退回它）
  let fail = ''
  const p = hosts.spawnAiOn(host, 'script', ['-qfec', `stty cols 500 rows 60 2>/dev/null; exec ${hosts.claudeBin(host)} setup-token`, '/dev/null'],
    { TERM: 'xterm-256color', NO_COLOR: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...runner.egressEnv('claude', host) }, hosts.workRoot(host))
  proc = p
  p.stdin!.on('error', () => {})
  const scan = () => {
    const lines = vt.lines()
    // 令牌一般在一行里；万一被界面的框折成两行（令牌正好顶到行尾），把下一行开头的那段接上
    const clean = (l: string) => l.replace(/[│┃║|]/g, ' ').trim()
    lines.forEach((l, i) => {
      const c = clean(l)
      const t0 = c.match(TOKEN_RE)?.[0]
      if (!t0) return
      const t = c.endsWith(t0) && lines[i + 1] ? t0 + (clean(lines[i + 1]).match(/^[A-Za-z0-9_-]+/)?.[0] ?? '') : t0
      if (t.length > token.length) { token = t; tokenShort = t0 }
    })
    if (j.codeAt && j.state === 'running') {
      const tail = lines.slice(-12)
      const retry = tail.filter((l) => RETRY_RE.test(l))
      // 刚交上去的一两秒里屏幕上可能还是上一次的提示，过一会儿再认
      if (retry.length && Date.now() - j.codeAt > 1500) {
        j.state = 'waitCode'
        j.codeAt = undefined
        j.message = `授权码没被接受（${retry.map((l) => l.trim().replace(/^[✘✗×\s]+/, '')).join(' ').slice(0, 200)}）。要贴浏览器页面上那串完整的授权码（中间有个 #）；以前拿到过 sk-ant-oat 开头的令牌，也可以直接贴它`
        log('授权码没被接受，等你重新贴\n')
      } else if (!retry.length) for (const l of tail) if (ERR_RE.test(l) && !/https:\/\//.test(l)) fail = l.trim().replace(/^[✘✗×\s]+/, '').slice(0, 200)
    }
    j.screen = lines.slice(-8).join('\n').replace(TOKEN_RE, '***').replace(/https:\/\/\S+/g, '（登录网址）').slice(-800)
    if (!j.url) {
      const u = raw.match(OSC8)?.[1] ?? lines.map((l) => l.match(URL_RE)?.[0]).find((u) => u && u.includes('oauth') && u.includes('state='))
      if (u && URL_RE.test(u)) { j.url = u; j.state = 'waitCode'; raw = ''; log('登录网址已生成，等你在浏览器里批准，再把授权码贴回来\n') }
    }
  }
  const decOut = new StringDecoder('utf8')
  const decErr = new StringDecoder('utf8')
  const onData = (s: string) => {
    vt.write(s)
    if (!j.url) raw = (raw + s).slice(-256 * 1024)
    scan()
    if ((token || fail) && j.state !== 'verifying' && j.state !== 'ok' && j.state !== 'fail') setTimeout(finish, 1200) // 这一帧可能还没画完
  }
  p.stdout!.on('data', (b: Buffer) => onData(decOut.write(b)))
  p.stderr!.on('data', (b: Buffer) => onData(decErr.write(b)))
  const timer = setTimeout(() => { if (j.state === 'running' || j.state === 'waitCode') { kill(); done('fail', j.url ? '等了 15 分钟没收到授权码，重新点「开始登录」' : '没拿到登录网址') } }, 15 * 60_000)
  // 授权码交上去 2 分钟还没结果：多半是界面换了说法认不出来，停下来把屏幕给人看
  const stuck = setInterval(() => {
    if (job !== j || finished) { clearInterval(stuck); return }
    if (j.codeAt && j.state === 'running') scan() // 提示画完以后不再有输出：定时再认一次
    if (j.codeAt && Date.now() - j.codeAt > 120_000 && j.state === 'running') { clearInterval(stuck); finished = true; clearTimeout(timer); kill(); done('fail', `交了授权码 2 分钟没结果，登录界面最后显示：${j.screen || '（空）'}。重新点「开始登录」，拿到授权码马上贴`) }
  }, 5000)
  let finished = false
  const finish = async () => {
    if (finished || job !== j) return
    scan()
    if (!token && !fail) return
    finished = true
    clearTimeout(timer)
    kill()
    if (!token) return done('fail', `没登录成功：${fail}（授权码只能用一次，重新点「开始登录」）`)
    log('已拿到令牌，')
    await verifyToken(j, token, tokenShort, '登录成功了，但')
  }
  p.on('close', () => { if (!finished) { scan(); if (token || fail) finish(); else if (j.state === 'running' || j.state === 'waitCode') { clearTimeout(timer); done('fail', `登录界面退出了：${vt.lines().slice(-4).join(' / ').replace(TOKEN_RE, '***').slice(0, 300) || '没有输出（服务器上可能没有 script 命令）'}`) } } })
  p.on('error', (e) => { clearTimeout(timer); done('fail', `启动不了：${e.message}`) })
  return j
}

/** 已经有 setup-token 拿到的订阅令牌（sk-ant-oat…）：不走浏览器授权，验证能用就保存 */
export function useToken(token: string, host = hosts.LOCAL): Job {
  if (job && (job.state === 'running' || job.state === 'waitCode' || job.state === 'waitDevice' || job.state === 'verifying')) throw new Error('正在做另一件事，等它做完')
  const t = (token.trim().match(TOKEN_RE)?.[0] ?? token.trim()).replace(/^export\s+CLAUDE_CODE_OAUTH_TOKEN=/, '').replace(/^["']|["']$/g, '')
  if (t.includes('#')) throw new Error('这是浏览器给的一次性授权码，不是令牌：它只能贴回发它的那一次登录（在别处登录拿到的码在这里用不了）。点「再登录一个账号」，用 Opero 打开的登录页拿授权码贴回来')
  if (!looksToken(t)) throw new Error('这不像令牌：要贴 claude setup-token 打印出来的那一整串（没有空格）')
  job = { id: uid('j'), type: 'login', executor: 'claude', host, state: 'verifying', log: '用现成的订阅令牌，', started: Date.now() }
  void verifyToken(job, t, '', '这个令牌')
  return job
}

/** 用令牌真跑一次 Claude Code，能用才加密保存（alt：令牌可能被折行接错时的另一种拼法） */
async function verifyToken(j: Job, token: string, alt: string, failPrefix: string) {
  j.state = 'verifying'
  log('正在验证能不能用…\n')
  const check = (t: string) => hosts.runAiOn(j.host, hosts.claudeBin(j.host), ['-p', '--max-turns', '1', '--output-format', 'text'], { env: { CLAUDE_CODE_OAUTH_TOKEN: t, ...runner.egressEnv('claude', j.host) }, input: 'Reply with exactly: OK', timeoutMs: 120_000 })
  let v = await check(token)
  if ((v.code !== 0 || !/OK/.test(v.out)) && alt && alt !== token) { const v2 = await check(alt); if (v2.code === 0 && /OK/.test(v2.out)) { v = v2; token = alt } }
  if (job !== j || j.state !== 'verifying') return // 中途被取消了
  const out = v.out.split(token).join('••••')
  // 这台连 Anthropic 被拒（国内等不支持的地区）：不是令牌的问题，要换网络出口
  if (/Request not allowed|unsupported_country|not available in your (country|region)|forbidden/i.test(out)) return done('fail', `这台服务器连 Anthropic 被拒绝（所在地区不支持，令牌本身多半没问题）：到上面第 2 步「网络出口」把 Claude 设成经海外的服务器出去，或者在页面顶上换到海外那台再登录。原话：${out.slice(-160)}`)
  if (v.code !== 0 || !/OK/.test(v.out)) return done('fail', `${failPrefix}用它跑 Claude Code 被拒绝：${out.slice(-300) || `退出码 ${v.code}`}`)
  await saveClaudeToken(token)
  log('验证通过，已加密保存\n')
  done('ok', `已登录（共 ${runner.claudeAccounts().length} 个账号，原来的照常能用），员工可以干活了`)
}

function kill() {
  const p = proc
  if (!p) return
  try { p.stdin?.end() } catch { /* 没了 */ }
  hosts.killTree(p)
}

/** 把浏览器里拿到的授权码写进正在跑的 setup-token（原始输入模式：先贴码，再单独发回车） */
export function sendCode(code: string) {
  const c = code.trim()
  if (!job || job.type !== 'login' || job.state !== 'waitCode' || !proc) throw new Error('现在没有在登录，重新点「开始登录」')
  if (!c || c.length > 400 || /[\r\n\x1b]/.test(c)) throw new Error('授权码不对')
  job.message = undefined
  // 贴的是以前 setup-token 拿到的长期令牌（sk-ant-oat…）：不用再走浏览器授权，关掉登录界面直接验证它
  const tok = c.match(TOKEN_RE)?.[0] ?? (!c.includes('#') && c.length >= 80 && looksToken(c) ? c : undefined)
  if (tok && tok === c) {
    const j = job
    kill()
    proc = null
    j.codeAt = undefined
    log('贴的是现成的订阅令牌，直接用它，')
    void verifyToken(j, tok, '', '这个令牌')
    return
  }
  const p = proc
  p.stdin!.write(c)
  setTimeout(() => p.stdin?.write('\r'), 400)
  job.state = 'running'
  job.codeAt = Date.now()
  log('收到授权码，正在向 Anthropic 确认…\n')
}

export function cancelJob() {
  kill()
  if (job && job.state !== 'ok' && job.state !== 'fail') done('fail', '已取消')
}

// ---------- Codex：用 ChatGPT 账号登录（codex login --device-auth） ----------
const DEVICE_URL_RE = /https:\/\/auth\.openai\.com\/[^\s"'<>]*device[^\s"'<>]*/
const DEVICE_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/
const PLAN: Record<string, string> = { plus: 'Plus', pro: 'Pro', prolite: 'Pro', team: 'Business', business: 'Business', enterprise: 'Enterprise', edu: 'Edu', free: 'Free', go: 'Go' }
export const planName = (p: string) => PLAN[p.toLowerCase()] ?? p
/** 设备码登录没成功时最常见的几个原因，原话一起给人看 */
const DEVICE_HELP = '常见原因：① ChatGPT 还没打开「设备码登录」——个人账号在 ChatGPT「设置 → 安全」里打开；Business / Enterprise / Edu 工作区要管理员在工作区权限里打开；② 码过期了（15 分钟内有效），或者输码时登录的不是要用的那个 ChatGPT 账号；③ 这台服务器连不上 auth.openai.com（上面第 2 步设网络出口）。'

export function startCodexLogin(host = hosts.LOCAL): Job {
  if (job && (job.state === 'running' || job.state === 'waitCode' || job.state === 'waitDevice' || job.state === 'verifying')) throw new Error('正在做另一件事，等它做完')
  const acct = uid('cr')
  job = { id: uid('j'), type: 'login', executor: 'codex', host, state: 'running', log: '', started: Date.now() }
  const j = job
  // CODEX_HOME = 这个账号自己的目录；codex 要一个终端才肯画登录提示，用 script 给它一个
  const script = 'b="$HOME/.opero/codex"; d="$b/$1"; mkdir -p "$d"; chmod 700 "$HOME/.opero" "$b" "$d" 2>/dev/null; export CODEX_HOME="$d"; '
    + 'exec script -qfec "stty cols 300 rows 50 2>/dev/null; exec \"$0\" login --device-auth -c cli_auth_credentials_store=file" /dev/null'
  const p = hosts.spawnAiOn(host, 'bash', ['-c', script, hosts.codexBin(host), acct], { TERM: 'xterm-256color', NO_COLOR: '1', ...runner.egressEnv('codex', host) }, hosts.workRoot(host))
  proc = p
  p.stdin!.on('error', () => {})
  let out = ''
  const dec = new StringDecoder('utf8')
  const onData = (b: Buffer) => {
    out = (out + dec.write(b).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r(?!\n)/g, '\n')).slice(-20_000)
    j.screen = out.trim().split('\n').slice(-6).join('\n').slice(-600)
    if (!j.userCode) {
      const url = out.match(DEVICE_URL_RE)?.[0]
      const code = out.slice(url ? out.indexOf(url) : 0).match(DEVICE_CODE_RE)?.[1]
      if (url && code) { j.url = url; j.userCode = code; j.state = 'waitDevice'; log(`设备码已生成：打开 ${url}，登录 ChatGPT，输入 ${code}\n`) }
    }
  }
  p.stdout!.on('data', onData)
  p.stderr!.on('data', onData)
  const cleanup = () => void hosts.runAiOn(host, 'bash', ['-c', 'rm -rf "$HOME/.opero/codex/$1"', '_', acct], { timeoutMs: 20_000 })
  const timer = setTimeout(() => { if (job === j && (j.state === 'running' || j.state === 'waitDevice')) { kill(); done('fail', j.userCode ? '等了 15 分钟没在浏览器里输码，码已经过期：重新点「用 ChatGPT 登录」' : `没拿到设备码：${j.screen || '没有输出'}`) } }, 16 * 60_000)
  p.on('close', async (code) => {
    clearTimeout(timer)
    if (job !== j || j.state === 'fail' || j.state === 'ok') { if (j.state !== 'ok') cleanup(); return }
    if (code !== 0) {
      cleanup()
      const said = out.trim().split('\n').filter((l) => l.trim()).slice(-3).join(' / ').slice(0, 300)
      return done('fail', `没登录成功${said ? `（Codex 说：${said}）` : ''}。${DEVICE_HELP}`)
    }
    j.state = 'verifying'
    log('浏览器里已经批准，正在读登录信息…\n')
    const r = await hosts.runAiOn(host, 'bash', ['-c', 'cat "$HOME/.opero/codex/$1/auth.json" 2>/dev/null', '_', acct], { timeoutMs: 20_000 })
    if (job !== j) return
    try {
      const { id, name } = saveCodexAuth(r.out.trim(), { id: acct, host })
      if (id !== acct) cleanup() // 同一个 ChatGPT 账号以前登录过：更新的是原来那个
      log('已加密保存\n')
      done('ok', `已登录「${name}」（共 ${runner.codexAccounts().length} 个 Codex 账号，原来的照常能用），正在试一下`)
    } catch (e) { cleanup(); done('fail', (e as Error).message) }
  })
  p.on('error', (e) => { clearTimeout(timer); done('fail', `启动不了：${e.message}`) })
  return j
}

/** 存一个 Codex 的 ChatGPT 订阅登录（auth.json 的内容：设备码登录拿到的，或者在别的电脑上 `codex login` 以后贴进来的）。
 *  同一个 ChatGPT 账号（邮箱一样）以前存过：更新那个账号的登录，不另加；新加的设成默认。返回账号 id */
export function saveCodexAuth(json: string, o: { id?: string; host?: string; name?: string; makeDefault?: boolean } = {}): { id: string; name: string } {
  let parsed: any
  try { parsed = JSON.parse(json) } catch { throw new Error('贴进来的不是 auth.json 的内容：要整个文件（从 { 到 }）') }
  const info = runner.codexAuthInfo(json)
  if (!info.ok) {
    if (typeof parsed?.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY) throw new Error('这个 auth.json 是用 API Key 登录的，不是 ChatGPT 订阅：直接在「贴 OpenAI API Key」里贴那个 Key')
    throw new Error('这个 auth.json 里没有 ChatGPT 登录的令牌：在电脑上先跑 codex login 用 ChatGPT 登录，再贴 ~/.codex/auth.json')
  }
  const conf = runner.aiConf()
  const same = info.email ? runner.codexAccounts().find((x) => runner.codexMode(x) === 'chatgpt' && get<Credential>('credentials', x)?.meta?.email === info.email) : undefined
  const id = same ?? o.id ?? uid('cr')
  const old = get<Credential>('credentials', id)
  const plan = info.plan ? planName(info.plan) : ''
  const name = o.name?.trim().slice(0, 60) || old?.name || `ChatGPT${plan ? ` ${plan}` : ''}${info.email ? ` · ${info.email}` : ' 订阅'}`
  setSecret(id, json.trim())
  const cred: Credential = { ...(old ?? { usedBy: [], group: 'AI', kind: 'Token', env: '生产', aiAllowed: true }), id, name,
    scope: 'ChatGPT 订阅（Codex）', updated: new Date().toLocaleString('zh-CN', { hour12: false }).slice(0, 16), ...(info.email ? { user: info.email } : {}),
    meta: { ...(old?.meta ?? {}), authMode: 'chatgpt', gen: String(Number(old?.meta?.gen ?? 0) + 1), ...(info.email ? { email: info.email } : {}), ...(plan ? { plan } : {}) } } as Credential
  put('credentials', cred)
  emit({ t: 'put', coll: 'credentials', item: { ...cred, hasSecret: true } })
  const accounts = [...new Set([...(conf.codexAccounts ?? []), ...(conf.codexCred ? [conf.codexCred] : []), id])]
  kvSet('ai', { ...conf, codexAccounts: accounts, codexCred: o.makeDefault === false ? conf.codexCred ?? id : id })
  audit({ via: '—', action: 'ai.login', target: `Codex（ChatGPT 订阅${plan ? ` ${plan}` : ''}）`, level: '危险', result: '成功', how: same ? '同一个 ChatGPT 账号重新登录，更新了它的登录' : `加了一个账号（共 ${accounts.length} 个），原来的照常能用` })
  return { id, name }
}

/** 登录 / 贴令牌：加一个账号（同一个令牌已经有了就用那个），设成默认。原来的账号和令牌都留着、照样能用——
 *  setup-token 每次发一个新的长期令牌，不会让别的令牌失效（别的项目在用的不受影响） */
async function saveClaudeToken(token: string) {
  const conf = runner.aiConf()
  const have = runner.claudeAccounts().find((id) => getSecret(id) === token)
  const id = have ?? uid('cr')
  if (!have) {
    setSecret(id, token)
    const email = await accountEmail(token)
    const n = runner.claudeAccounts().length + 1
    const cred: Credential = { id, name: email ? `Claude · ${email}` : `Claude 账号 ${n}`, group: 'AI', kind: 'Token', env: '生产', scope: 'Claude 订阅（一年有效）', usedBy: [], updated: new Date().toLocaleString('zh-CN', { hour12: false }).slice(0, 16), aiAllowed: true, meta: { authMode: 'oauth' }, ...(email ? { user: email } : {}) }
    put('credentials', cred)
    emit({ t: 'put', coll: 'credentials', item: { ...cred, hasSecret: true } })
  }
  const accounts = [...new Set([...(conf.claudeAccounts ?? []), ...(conf.claudeCred ? [conf.claudeCred] : []), id])]
  kvSet('ai', { ...conf, claudeCred: id, claudeAccounts: accounts })
  audit({ via: '—', action: 'ai.login', target: 'Claude Code（订阅）', level: '危险', result: '成功', how: have ? '已有的账号，设成默认' : `加了一个账号（共 ${accounts.length} 个），原来的照常能用` })
}
/** 订阅令牌是哪个账号（邮箱）：读不到就算了 */
async function accountEmail(token: string): Promise<string> {
  try {
    const r = await fetch('https://api.anthropic.com/api/oauth/profile', { headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' }, signal: AbortSignal.timeout(8000) })
    if (!r.ok) return ''
    const j: any = await r.json()
    return String(j?.account?.email_address ?? j?.account?.email ?? '').slice(0, 80)
  } catch { return '' }
}

// ---------- 小终端模拟器：只还原屏幕上的字（光标移动、擦除、换行滚屏），颜色等一律忽略 ----------
class Screen {
  rows: number
  cols: number
  cells: string[][]
  r = 0
  c = 0
  pend = ''
  constructor(rows: number, cols: number) {
    this.rows = rows
    this.cols = cols
    this.cells = Array.from({ length: rows }, () => this.blank())
  }
  blank() { return Array<string>(this.cols).fill(' ') }
  clamp() { this.r = Math.max(0, Math.min(this.rows - 1, this.r)); this.c = Math.max(0, Math.min(this.cols, this.c)) }
  lf() { if (this.r >= this.rows - 1) { this.cells.shift(); this.cells.push(this.blank()) } else this.r++ }
  put(ch: string) { if (this.c >= this.cols) { this.c = 0; this.lf() } this.cells[this.r][this.c++] = ch }
  erase(row: number, from: number, to: number) { if (row < 0 || row >= this.rows) return; for (let i = Math.max(0, from); i < Math.min(to, this.cols); i++) this.cells[row][i] = ' ' }
  clear() { this.cells = Array.from({ length: this.rows }, () => this.blank()) }
  csi(params: string, fin: string) {
    if (/^[?<>=]/.test(params)) {
      if (params.startsWith('?') && (fin === 'h' || fin === 'l') && /104[79]/.test(params)) { this.clear(); this.r = this.c = 0 }
      return
    }
    const n = params.split(';').map((x) => (x.trim() === '' ? -1 : Number(x)))
    const arg = (i: number, d: number) => (n[i] !== undefined && n[i] >= 0 && !Number.isNaN(n[i]) ? n[i] : d)
    const one = () => Math.max(1, arg(0, 1))
    switch (fin) {
      case 'A': this.r -= one(); break
      case 'B': case 'e': this.r += one(); break
      case 'C': case 'a': this.c += one(); break
      case 'D': this.c -= one(); break
      case 'E': this.r += one(); this.c = 0; break
      case 'F': this.r -= one(); this.c = 0; break
      case 'G': case '`': this.c = one() - 1; break
      case 'd': this.r = one() - 1; break
      case 'H': case 'f': this.r = arg(0, 1) - 1; this.c = arg(1, 1) - 1; break
      case 'J': {
        const m = arg(0, 0)
        if (m === 0) { this.erase(this.r, this.c, this.cols); for (let i = this.r + 1; i < this.rows; i++) this.erase(i, 0, this.cols) }
        else if (m === 1) { for (let i = 0; i < this.r; i++) this.erase(i, 0, this.cols); this.erase(this.r, 0, this.c + 1) }
        else this.clear()
        break
      }
      case 'K': { const m = arg(0, 0); if (m === 0) this.erase(this.r, this.c, this.cols); else if (m === 1) this.erase(this.r, 0, this.c + 1); else this.erase(this.r, 0, this.cols); break }
      case 'X': this.erase(this.r, this.c, this.c + one()); break
      case 'P': { const l = this.cells[this.r]; if (l) { const k = one(); l.splice(this.c, k); while (l.length < this.cols) l.push(' ') } break }
      case 'S': for (let i = 0; i < one(); i++) { this.cells.shift(); this.cells.push(this.blank()) } break
    }
    this.clamp()
  }
  write(input: string) {
    const b = this.pend + input
    this.pend = ''
    let i = 0
    while (i < b.length) {
      const ch = b[i]
      if (ch === '\x1b') {
        if (i + 1 >= b.length) { this.pend = b.slice(i); return }
        const nx = b[i + 1]
        if (nx === '[') {
          let j = i + 2
          while (j < b.length && (b.charCodeAt(j) < 0x40 || b.charCodeAt(j) > 0x7e)) j++
          if (j >= b.length) { if (b.length - i < 16384) this.pend = b.slice(i); return }
          this.csi(b.slice(i + 2, j), b[j])
          i = j + 1
        } else if (']P_^X'.includes(nx)) {
          let j = i + 2
          let end = -1
          while (j < b.length) {
            if (b[j] === '\x07') { end = j + 1; break }
            if (b[j] === '\x1b' && b[j + 1] === '\\') { end = j + 2; break }
            j++
          }
          if (end < 0) { if (b.length - i < 16384) this.pend = b.slice(i); return }
          i = end
        } else if ('()*+#% '.includes(nx)) i += 3
        else i += 2
      } else if (ch === '\r') { this.c = 0; i++ }
      else if (ch === '\n' || ch === '\x0b' || ch === '\x0c') { this.lf(); i++ }
      else if (ch === '\b') { if (this.c > 0) this.c--; i++ }
      else if (ch === '\t') { this.c = Math.min((Math.floor(this.c / 8) + 1) * 8, this.cols - 1); i++ }
      else if (ch < ' ' || ch === '\x7f') i++
      else { const cp = b.codePointAt(i)!; const s = String.fromCodePoint(cp); this.put(s); i += s.length }
    }
  }
  lines() { return this.cells.map((l) => l.join('').trimEnd()).filter((l) => l.trim()) }
}
