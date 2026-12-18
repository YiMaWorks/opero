// 连服务器：用保险箱里的账号密码 / 私钥经 SSH 执行命令（Opero 自己连，AI 只拿到输出）。
// 主机指纹第一次连上时记下来，之后对不上就拒绝（防中间人）。「本机」= Opero 自己这台，直接跑。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import ssh2 from 'ssh2'
import { all, get, put } from './db.ts'
import { emit } from './bus.ts'
import { getSecret, scrub } from './vault.ts'
import * as agents from './agents.ts'
import type { Credential, Server } from './types.ts'
import { sysInfo } from './sysinfo.ts'

export const LOCAL_ID = 'local'

export interface ExecResult { code: number; out: string; ms: number }

const MAX_OUT = 200_000

export function execOn(sv: Server, command: string, timeoutMs = 60_000): Promise<ExecResult> {
  return execOnEnv(sv, command, {}, timeoutMs)
}

/** 带环境变量跑（密码这类放环境变量，不出现在命令行里）；SSH 的只能拼在命令前面，输出照样抹掉 */
export function execOnEnv(sv: Server, command: string, env: Record<string, string>, timeoutMs = 60_000, cwd?: string): Promise<ExecResult> {
  const secrets = Object.values(env).filter((v) => v.length >= 6)
  const clean = (r: ExecResult) => (secrets.length ? { ...r, out: scrub(r.out, secrets) } : r)
  if (sv.id === LOCAL_ID && !localRoot()) return execLocal(command, timeoutMs, env, cwd).then(clean)
  if (agents.isAgent(sv)) return agents.exec(sv.id, command, { timeoutMs, env, cwd }).then(clean) // 装了 Agent 的：经 Agent（root）跑，不用 SSH
  const exp = Object.entries(env).map(([k, v]) => `export ${k}='${v.replace(/'/g, `'\\''`)}'; `).join('')
  return execSsh(sv, `${exp}${cwd ? `cd '${cwd}' && ` : ''}${command}`, timeoutMs).then(clean)
}

const HAS_BASH = ['/bin/bash', '/usr/bin/bash'].some((f) => { try { return fs.statSync(f).isFile() } catch { return false } })
function execLocal(command: string, timeoutMs: number, env: Record<string, string> = {}, cwd?: string): Promise<ExecResult> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    // 有 bash 用 bash（编译模板、部署脚本里有 set -o pipefail 这类 bash 才认的）；没有才退回 sh
    const p = spawn(HAS_BASH ? 'bash' : 'sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } as Record<string, string>, cwd })
    let out = ''
    const add = (b: Buffer) => { if (out.length < MAX_OUT) out += b.toString() }
    p.stdout.on('data', add)
    p.stderr.on('data', add)
    const timer = setTimeout(() => { p.kill('SIGKILL'); out += '\n[超时，已停止]' }, timeoutMs)
    p.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, ms: Date.now() - t0 }) })
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: String(e), ms: Date.now() - t0 }) })
  })
}

function execSsh(sv: Server, command: string, timeoutMs: number): Promise<ExecResult> {
  const t0 = Date.now()
  const cred = sv.credential ? get<Credential>('credentials', sv.credential) : undefined
  const secret = sv.credential ? getSecret(sv.credential) : undefined
  return new Promise((resolve) => {
    const c = new ssh2.Client()
    let out = ''
    let done = false
    const finish = (code: number, extra = '') => {
      if (done) return
      done = true
      clearTimeout(timer)
      c.end()
      resolve({ code, out: scrub(out + extra, [secret]), ms: Date.now() - t0 })
    }
    const timer = setTimeout(() => finish(-1, '\n[超时，已停止]'), timeoutMs)
    c.on('ready', () => {
      c.exec(command, (err, stream) => {
        if (err) { finish(-1, String(err.message)); return }
        const add = (b: Buffer) => { if (out.length < MAX_OUT) out += b.toString() }
        stream.on('data', add)
        stream.stderr.on('data', add)
        stream.on('close', (code: number | null) => finish(code ?? 0))
      })
    })
    c.on('error', (e) => finish(-1, `连不上：${e.message}`))
    const isKey = !!secret && /PRIVATE KEY/.test(secret)
    try {
      c.connect({
        host: sv.ip,
        port: sv.port || 22,
        username: sv.user || cred?.user || 'root',
        ...(isKey ? { privateKey: secret } : { password: secret }),
        readyTimeout: 12_000,
        hostHash: 'sha256',
        hostVerifier: (hash: string) => {
          const cur = get<Server>('servers', sv.id)
          if (!cur) return false
          if (!cur.hostKey) { put('servers', { ...cur, hostKey: hash }); return true }
          return cur.hostKey === hash
        },
      } as ssh2.ConnectConfig)
    } catch (e) {
      finish(-1, `连不上：${(e as Error).message}`)
    }
  })
}

// ---------- 健康：CPU / 内存 / 磁盘 / 系统 ----------
const HEALTH = `(. /etc/os-release 2>/dev/null; echo "OS=$PRETTY_NAME"); echo "CPUS=$(nproc 2>/dev/null)";
awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print "MEM=" t " " a}' /proc/meminfo;
df -P / | awk 'NR==2{print "DISK=" $5}';
head -1 /proc/stat; sleep 1; head -1 /proc/stat`

export function parseHealth(out: string) {
  const get1 = (k: string) => out.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? ''
  const stats = [...out.matchAll(/^cpu\s+(.+)$/gm)].map((m) => m[1].trim().split(/\s+/).map(Number))
  let cpu = 0
  if (stats.length >= 2) {
    const idle = (a: number[]) => a[3] + (a[4] ?? 0)
    const total = (a: number[]) => a.reduce((x, y) => x + y, 0)
    const dt = total(stats[1]) - total(stats[0])
    cpu = dt > 0 ? Math.round(100 * (1 - (idle(stats[1]) - idle(stats[0])) / dt)) : 0
  }
  const [mt, ma] = get1('MEM').split(' ').map(Number)
  const mem = mt ? Math.round(100 * (1 - ma / mt)) : 0
  const disk = Number(get1('DISK').replace('%', '')) || 0
  const gb = mt ? Math.round(mt / 1048576) : 0
  const os = [get1('OS'), get1('CPUS') && `${get1('CPUS')} 核`, gb && `${gb}G`].filter(Boolean).join(' · ')
  return { cpu, mem, disk, os }
}

export async function checkServer(sv: Server): Promise<Server> {
  if (agents.isAgent(sv)) return get<Server>('servers', sv.id) ?? sv // Agent 自己每 30 秒报一次
  const r = await execOn(sv, HEALTH, 20_000)
  const cur = get<Server>('servers', sv.id) ?? sv
  let next: Server
  if (r.code === 0 && /MEM=/.test(r.out)) {
    const h = parseHealth(r.out)
    next = { ...cur, ...h, online: true, checked: Date.now(), error: undefined, ...(sv.id === LOCAL_ID ? { sys: sysInfo() } : {}) }
  } else {
    next = { ...cur, online: false, checked: Date.now(), error: r.out.slice(-300) }
  }
  put('servers', next)
  emit({ t: 'put', coll: 'servers', item: next })
  return next
}

/** 这台机器的编号（和 Agent 读的同一个文件）：在这台上装 Agent 时，按它认出是「本机」，挂到本机上而不是多出一台 */
function localMachineId() {
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) { try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v } catch { /* 下一个 */ } }
  return ''
}
export function ensureLocal() {
  const machineId = localMachineId()
  const cur = get<Server>('servers', LOCAL_ID)
  if (cur) { if (machineId && !cur.machineId) put('servers', { ...cur, machineId }); return }
  put<Server>('servers', {
    id: LOCAL_ID, name: '本机', ip: '127.0.0.1', env: '开发', os: `${os.type()} ${os.release()}`, agent: 'Opero 所在', online: true,
    cpu: 0, mem: 0, disk: 0, services: [{ name: 'opero', status: '运行中' }], logs: [], ...(machineId ? { machineId } : {}),
  })
}
/** 本机装了 Agent 并且在线：要 root 的活（部署、开目录权限、跑命令）经它跑；没装或掉线就用 Opero 自己的用户 */
export const localRoot = () => agents.agentOnline(get<Server>('servers', LOCAL_ID))

let busy = false
export function startHealthLoop() {
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      agents.sweep()
      // 本机一直自己查（装了 Agent 也查：Agent 掉线时本机照样在线）
      await Promise.all(all<Server>('servers').filter((s) => s.id === LOCAL_ID || (!agents.isAgent(s) && s.via !== 'pending' && s.via !== 'rejected' && !s.agentFp)).map((s) => checkServer(s).catch(() => {})))
    } finally { busy = false }
  }
  setTimeout(tick, 3000)
  setInterval(tick, 60_000).unref()
  setInterval(() => agents.sweep(), 30_000).unref()
}

// ---------- 只读命令判断（认不出的一律当写） ----------
// 只读的才不用确认，所以宁可错当成写：白名单里的命令，再按子命令 / 参数排除会改东西的用法。
// （env 不在名单里：env 后面能跟任意命令；换行、分号、&、反引号、$()、重定向一律当写）
const RO = /^(docker-compose|getent|host|resolvectl|traceroute|tracepath|mtr|arp|route|nc|timedatectl|hostnamectl|lsb_release|arch|getconf|locale|whereis|type|diff|cmp|comm|column|nl|tac|rev|strings|od|xxd|base64|sha1sum|sha512sum|cksum|xzcat|bzcat|zless|realpath|readlink|basename|dirname|openssl|cat|head|tail|less|grep|egrep|zgrep|zcat|ls|ll|df|du|free|uptime|uname|whoami|id|hostname|date|ps|top|pgrep|ss|netstat|lsof|ip|ifconfig|ping|dig|nslookup|curl|wget|journalctl|systemctl|docker|nginx|stat|file|wc|sort|uniq|awk|sed|cut|tr|find|which|printenv|echo|pwd|nproc|lscpu|lsblk|mount|vmstat|iostat|dmesg|last|w|who|git|tree|md5sum|sha256sum|jq|crontab|kubectl)\b/
const WRITE_SUB: [RegExp, RegExp][] = [
  [/^systemctl\b/, /^systemctl\s+(status|is-active|is-enabled|is-failed|list-units|list-timers|list-unit-files|show|cat)\b/],
  [/^docker\b/, /^docker\s+(ps|logs|images|inspect|stats(?=.*--no-stream)|top|version|info|port|diff|history|(container|image|network|volume)\s+(ls|inspect|logs|port|top|diff|history)|compose\s+((-f|--file|-p|--project-name|--project-directory|--env-file)\s+\S+\s+)*(ps|config|logs|ls|images|top|version|port))\b/],
  [/^docker-compose\b/, /^docker-compose\s+((-f|--file|-p|--project-name|--project-directory|--env-file)\s+\S+\s+)*(ps|config|logs|images|top|version|port)\b/],
  [/^nginx\b/, /^nginx\s+-(t|T|v|V)\b/],
  // git：只认看的子命令；branch 只认列出来，remote 只认 -v / show / get-url
  [/^git\b/, /^git\s+(status|log|diff|show|rev-parse|describe|blame|ls-files|shortlog|branch|remote(\s+(-v|show|get-url)\b.*)?$)(?!.*--output)/],
  [/^git\s+branch\b/, /^git\s+branch(?!.*\s(-[a-zA-Z]*[dDmMcCfu]\b|--(delete|move|copy|force|set-upstream-to|set-upstream|unset-upstream|edit-description)\b))(?!\s+[^-\s])/],
  [/^git\s+remote\b/, /^git\s+remote(\s+(-v|show|get-url)\b.*)?$/],
  [/^crontab\b/, /^crontab\s+-l\b/],
  [/^kubectl\b/, /^kubectl\s+(get|describe|logs|top|version)\b/],
  [/^curl\b/, /^curl(?!.*\s(-[a-zA-Z]*[XdFTOoK]\b|--(data|data-\w+|form|upload-file|request|output|remote-name|config|create-dirs|json)\b))/],
  // wget 不带参数会把文件存到当前目录：只认输出到屏幕 / --spider 的用法
  [/^wget\b/, /^wget(?=.*(\s-[a-zA-Z]*O\s*-(\s|$)|--spider|--output-document=-))(?!.*--(post-data|post-file|body-data|method)\b)/],
  // sed：不许 -i，也不许 w（写文件）、e（跑命令）这类命令
  [/^sed\b/, /^sed(?!.*(\s-[a-zA-Z]*i|--in-place))(?!.*([/;'"{}\s\d$]|^)(w|W|e)(\s|'|"|$))/],
  // awk：程序在引号里，print > "文件"、print | "命令" 都能写 / 跑：有 > 或 | 就当写
  [/^awk\b/, /^awk(?!.*\b(system|close)\s*\()(?![^]*[>|])/],
  [/^find\b/, /^find(?!.*\s-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b)/],
  [/^sort\b/, /^sort(?!.*\s(-[a-zA-Z]*o\b|--output\b))/],
  [/^date\b/, /^date(?!.*\s(-[a-zA-Z]*s\b|--set\b))/],
  [/^hostname\b/, /^hostname(\s+-[a-zA-Z]+)*\s*$/],
  [/^mount\b/, /^mount(\s+(-l|-v))*\s*$/],
  [/^ip\b/, /^ip(?!.*\b(add|del|delete|change|replace|set|flush|append|prepend|save|restore|exec)\b)/],
  [/^ifconfig\b/, /^ifconfig(\s+-a)?(\s+[\w.:-]+)?\s*$/],
  [/^dmesg\b/, /^dmesg(?!.*\s(-[a-zA-Z]*[cCD]\b|--(clear|read-clear|console-off|console-level)\b))/],
  [/^journalctl\b/, /^journalctl(?!.*--(vacuum-\w+|rotate|flush|sync|relinquish-var|setup-keys|update-catalog))/],
  [/^ss\b/, /^ss(?!.*\s(-[a-zA-Z]*K\b|--kill\b))/],
  [/^top\b/, /^top\s+.*-b\b/],
  // 网络 / 系统查询：只认看的用法
  [/^nc\b/, /^nc\s+(-[a-zA-Z]*z[a-zA-Z]*\s+)/],
  [/^route\b/, /^route(\s+-[ne]+)*\s*$/],
  [/^resolvectl\b/, /^resolvectl(\s+(status|query|dns|domain|statistics)\b.*)?$/],
  [/^(timedatectl|hostnamectl)\b/, /^(timedatectl|hostnamectl)(\s+(status|show|list-timezones))?\s*$/],
  [/^mtr\b/, /^mtr\s+.*(--report|-[a-zA-Z]*r)\b/],
  [/^xxd\b/, /^xxd(?!.*\s-[a-zA-Z]*r)/],
  [/^openssl\b/, /^openssl\s+(version|x509\s+.*-noout|s_client\b(?=.*<\s*\/dev\/null|.*-servername))/],
  [/^diff\b/, /^diff(?!.*\s(-[a-zA-Z]*o\b|--output))/],
]
/** 只读的命令直接跑；不是的返回哪一段认不出（给确认卡片上说清楚）。
 *  组合命令（; && || | 换行、for / if / while、cd、变量赋值、$(…)）拆开一段段看，每段都得是只读的；
 *  重定向只认丢掉输出（>/dev/null、2>&1）和从文件读（< 文件）；反引号、<<、<( )、后台 & 一律当写。宁可错当成写。 */
export function writeWhy(cmd: string, depth = 0): string {
  const c = cmd.trim()
  if (!c) return '命令是空的'
  if (depth > 3) return '嵌套太深'
  if (/\bsudo\b/.test(c)) return 'sudo'
  const segs: string[] = []
  let cur = ''
  let q: '' | "'" | '"' = ''
  for (let i = 0; i < c.length; i++) {
    const ch = c[i]
    if (q === "'") { cur += ch; if (ch === "'") q = ''; continue }
    if (ch === '\\') { cur += ch + (c[i + 1] ?? ''); i++; continue }
    if (ch === '`') return '反引号里的命令'
    if (ch === '$' && c[i + 1] === '(') {
      // $( … )：里面的命令也得是只读的；整个换成一个占位
      let d = 0, j = i + 1, qq: '' | "'" | '"' = ''
      for (; j < c.length; j++) {
        const x = c[j]
        if (qq) { if (x === qq) qq = ''; else if (x === '\\') j++; continue }
        if (x === "'" || x === '"') qq = x
        else if (x === '\\') j++
        else if (x === '(') d++
        else if (x === ')' && --d === 0) break
      }
      if (j >= c.length) return '括号没配对'
      const inner = c.slice(i + 2, j)
      if (inner.startsWith('(')) return '算术 / 子命令写法认不出'
      const w = writeWhy(inner, depth + 1)
      if (w) return w
      cur += 'X'
      i = j
      continue
    }
    if (q === '"') { cur += ch; if (ch === '"') q = ''; continue }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue }
    // 下面都是引号外面
    if (ch === '<') {
      if (c[i + 1] === '<' || c[i + 1] === '(') return 'heredoc / <( ) 认不出'
      cur += ch // 从文件读：没问题
      continue
    }
    if (ch === '>' || (ch === '&' && c[i + 1] === '>')) {
      // 重定向：只认丢掉输出、并到另一个输出
      const rest = c.slice(ch === '&' ? i + 1 : i)
      const m = /^(>>?|>\|)\s*(\/dev\/null\b|&[12]\b|&-)/.exec(rest)
      if (!m) return `写文件（${rest.slice(0, 30)}）`
      cur = cur.replace(/\s*[12]?$/, ' ')
      i += (ch === '&' ? 1 : 0) + m[0].length - 1
      continue
    }
    if (ch === '\n' || ch === ';') { segs.push(cur); cur = ''; continue }
    if (ch === '&') {
      if (c[i + 1] === '&') { segs.push(cur); cur = ''; i++; continue }
      return '放到后台跑（&）'
    }
    if (ch === '|') {
      segs.push(cur); cur = ''
      if (c[i + 1] === '|' || c[i + 1] === '&') i++
      continue
    }
    cur += ch
  }
  if (q) return '引号没配对'
  segs.push(cur)
  for (const raw of segs) {
    const w = segWhy(raw, depth)
    if (w) return w
  }
  return ''
}
export const isReadOnly = (cmd: string): boolean => !writeWhy(cmd)

/** 一段（没有 ; && | 了）：去掉流程控制、赋值、cd 这些不改东西的，剩下的命令按白名单看 */
function segWhy(raw: string, depth: number): string {
  let p = raw.trim().replace(/^[({]\s*/, '').replace(/\s*[)}]$/, '').trim()
  for (;;) {
    const m = /^(then|do|else|if|elif|while|until|!)\s+/.exec(p)
    if (!m) break
    p = p.slice(m[0].length).trim()
  }
  if (!p || /^(done|fi|esac|then|do|else|\{|\}|\(|\))$/.test(p)) return ''
  if (/^for\s+[A-Za-z_]\w*\s+in\b/.test(p) || /^for\s+[A-Za-z_]\w*\s*$/.test(p)) return ''
  // 开头的变量赋值（A=1 cmd / export A=1）：能改程序去哪找、怎么加载的那几个不行
  for (;;) {
    const m = /^(?:export\s+|local\s+|readonly\s+)?([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s"']*)\s*/.exec(p)
    if (!m) break
    if (/^(PATH|LD_\w+|BASH_ENV|ENV|IFS|PS4|PROMPT_COMMAND|GIT_\w+)$/.test(m[1])) return `改 ${m[1]}`
    p = p.slice(m[0].length).trim()
  }
  if (!p) return ''
  if (/^env\s*$/.test(p)) return '' // 只是列出环境变量（env 后面跟命令的不行）
  if (/^(cd|pushd|popd|true|false|:|test|\[|\[\[|read|sleep|basename|dirname|readlink|realpath|printf|set\s+-[eouxv]+|set\s+-o\s+\w+|shopt\s+-s\s+\w+)(\s|$)/.test(p)) return ''
  // timeout 10 cmd / nice cmd：看后面的
  const t = /^(timeout(\s+-\S+)*\s+\d+[smh]?|nice(\s+-n\s*-?\d+)?)\s+/.exec(p)
  if (t) return segWhy(p.slice(t[0].length), depth)
  // sh -c '…' / bash -c "…"：看引号里的那条
  const shc = /^(?:ba|z|da)?sh\s+(?:-[a-z]+\s+)*-c\s+(['"])([\s\S]*)\1\s*$/.exec(p)
  if (shc) return writeWhy(shc[2], depth + 1)
  // 问版本：java -version、node -v、python3 --version、nginx -V…
  if (/^[\w.+-]+\s+(-v|-V|--version|-version)\s*$/.test(p)) return '' // 只认横杠的（「rm version」这种是删文件）
  // docker exec [选项] 容器 命令：看容器里跑的那条
  const dx = /^docker\s+(container\s+)?exec\s+((?:-(?:-user|-workdir|-env|u|w|e)\s+\S+\s+|-[ditT]+\s+|--(?:interactive|tty|detach)\s+)*)(\S+)\s+(.+)$/.exec(p)
  if (dx) return /\s-[a-zA-Z]*d|--detach/.test(` ${dx[2]}`) ? 'docker exec -d（放到后台）' : writeWhy(dx[4], depth + 1)
  if (!RO.test(p)) return `认不出是只读的：${p.slice(0, 60)}`
  for (const [is, ok] of WRITE_SUB) if (is.test(p) && !ok.test(p)) return `会改东西：${p.slice(0, 60)}`
  return ''
}

/** 明显危险：不管审核方式，都要你本人确认 */
/** 危险命令的规则，每条带一句人话：卡片上告诉主人「为什么要你确认」 */
const DANGER_RULES: [RegExp, string][] = [
  [/\bmkfs\b/i, '会格式化磁盘，上面的数据全没'],
  [/\bdd\s+if=/i, '会直接往磁盘 / 设备上写数据，写错了数据就没了'],
  [/\bshutdown\b|\bpoweroff\b|\binit\s+0\b/i, '会关掉这台服务器'],
  [/\breboot\b/i, '会重启这台服务器，上面的服务会断一会'],
  [/:\(\)\s*\{/, '会把服务器跑死（fork 炸弹）'],
  [/\bchmod\s+-R\s+777\s+\//i, '会把整个系统的权限改成谁都能改'],
  [/\bdrop\s+(database|table)\b/i, '会删掉数据库 / 表'],
  [/\btruncate\s+table\b/i, '会清空一张表'],
  [/\bgit\s+push\s+.*--force\b/i, '会强推，覆盖远端的提交（别人的代码可能被冲掉）'],
  [/\biptables\s+-F\b/i, '会清空防火墙规则'],
]
/** 删的东西危险不危险：根、家目录、系统目录、只有一两层的路径（/home、/srv/app）、带变量 / 通配根的才算；/tmp 下面、更深的子目录、相对路径不算。返回说明（不危险返回空） */
function dangerousRm(raw: string): string {
  // 先把命令里的赋值按顺序代进去：T=/srv/a/b/tmp && F=$T/vk.$$ && rm -rf $F 删的其实是 /srv/a/b/tmp/vk.<进程号>
  // （$$ / $RANDOM 这种每次不一样的，当成固定的一段字：路径前面写死的部分已经看得出删哪里）
  const vars = new Map<string, string>()
  const sub = (s: string) => s.replace(/\$\$|\$\{?(?:RANDOM|BASHPID|PPID)\}?/g, '0').replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, n) => vars.get(n) ?? all)
  for (const m of raw.matchAll(/(?:^|[;&|\s(])(?:export\s+|local\s+|readonly\s+)?([A-Za-z_]\w*)=('[^']*'|"[^"]*"|[^\s;&|"'`]+)(?=[\s;&|)]|$)/g)) {
    const v = m[2]
    vars.set(m[1], v.startsWith("'") ? v.slice(1, -1) : sub(v.startsWith('"') ? v.slice(1, -1) : v))
  }
  const cmd = raw.replace(/"?(\$\$|\$\{?[A-Za-z_]\w*\}?)"?/g, (all, x) => { const s = sub(x); return s === x ? all : s })
  for (const m of cmd.matchAll(/\brm\s+((?:-[a-zA-Z]+\s+)*)([^;&|]*)/g)) {
    if (!/r/i.test(m[1])) continue
    for (const q of m[2].trim().split(/\s+/).filter(Boolean)) {
      const t = q.replace(/^["']+|["']+$/g, '')
      if (/^(\/|~|~\/|\*|\/\*)$/.test(t)) return `会删掉 ${t} 下面的全部东西`
      if (/^(\.|\.\.|\.\/\*?)$/.test(t)) return `会删掉当前目录（${t}）下面的全部东西`
      if (/\$|`/.test(t)) {
        // 还剩变量：前面写死的目录够深（不是根 / 系统目录 / 一两层的大目录），删的就只是那下面的东西
        const fixed = t.slice(0, t.search(/[$`]/))
        const dir = fixed.slice(0, fixed.lastIndexOf('/') + 1)
        const depth = dir.split('/').filter(Boolean).length
        if (/^\/(tmp|var\/tmp)\/./.test(fixed) || (dir.startsWith('/') && depth >= 3 && !/^\/(etc|usr|bin|sbin|lib|lib64|boot|proc|sys|dev|root)\//.test(dir))) continue
        return `要删的目录是个变量（${t}），从命令里看不出到底删哪里`
      }
      if (/^\/(tmp|var\/tmp)\/./.test(t)) continue
      if (t.startsWith('/') && t.replace(/\/+$/, '').split('/').filter(Boolean).length <= 2) return `会整个删掉 ${t}（层级很浅的大目录）`
      if (/^\/(etc|usr|bin|sbin|lib|lib64|boot|proc|sys|dev|root)(\/|$)/.test(t)) return `会删系统目录里的 ${t}`
    }
  }
  return ''
}
/** 灾难性命令：员工自己的终端里遇到直接拒绝、把原因告诉它，不弹卡片问主人（主人也不在这里批）。
 *  别的命令都直接跑：员工是没有 root 的 AI 用户，系统目录它本来就改不了；内存 / CPU 有看守兜底 */
const CATASTROPHIC_RULES: [RegExp, string][] = [
  [/\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(-[a-zA-Z]+\s+)*("|')?(\/|\/\*|~|~\/|\$HOME|\$\{HOME\}|\*)("|')?(\s|$|;|&|\|)/, '会删掉根目录 / 家目录下的全部东西'],
  [/\bmkfs\b|\bfdisk\b|\bparted\b/i, '会格式化 / 重新分区磁盘'],
  [/\bdd\s+[^|;&]*\bof=\/dev\/|>\s*\/dev\/(sd|nvme|vd|xvd)/i, '会直接往磁盘设备上写数据'],
  [/:\(\)\s*\{/, '会把服务器跑死（fork 炸弹）'],
  [/\b(shutdown|poweroff|halt)\b|\breboot\b|\binit\s+0\b/i, '会关掉 / 重启这台服务器'],
  [/\bchmod\s+-R\s+777\s+\/(\s|$)/i, '会把整个系统改成谁都能改'],
  [/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z)?sh\b/i, '会从网上下载脚本直接执行'],
]
export const CATASTROPHIC = { why: (cmd: string): string => CATASTROPHIC_RULES.find(([re]) => re.test(cmd))?.[1] ?? '' }

/** 危险命令（在别的服务器上以 root 跑的 server_exec 用，要主人确认）：删根 / 系统目录、格式化、关机、删库、强推……；why 给出人话原因（不危险返回空） */
export const DANGER = {
  why: (cmd: string): string => DANGER_RULES.find(([re]) => re.test(cmd))?.[1] ?? dangerousRm(cmd),
  test: (cmd: string) => !!DANGER.why(cmd),
}
