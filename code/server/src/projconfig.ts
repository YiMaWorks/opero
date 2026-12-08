// 项目配置：每个发布目标（环境）一份键值，普通值明文、秘密引用保险箱里的凭证（员工看不到值）。
//   发布时写进那台服务器的部署目录：.env（默认）里 Opero 管的那一段（`# >>> Opero` 到 `# <<< Opero`，别的行不动、同名的旧行去掉），
//   或者整个 JSON 文件；文件属主跟部署目录、权限 600。只改了配置可以单独下发（apply），有服务名的顺手重启。
// 员工用 project_config 工具改（生产的要主人确认），网页在项目页「配置」里就地改。
import { get } from './db.ts'
import { getSecret } from './vault.ts'
import { execOnEnv } from './ssh.ts'
import { q } from './git.ts'
import { buildsOf } from './build.ts'
import type { ConfigItem, Credential, Deploy, ProjectConfig, Server, Workspace } from './types.ts'

export const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
export const fileOf = (c?: ProjectConfig) => (c?.file || (c?.format === 'json' ? 'config/opero.json' : '.env')).replace(/^\/+/, '')
export function checkFile(f: string): string | undefined {
  if (!/^[\w.@+-][\w./@+-]*$/.test(f) || f.split('/').includes('..')) return '配置文件写相对部署目录的路径，比如 .env、config/app.json'
  return undefined
}

/** 一项的值：普通值，或者凭证（好几样的取 part） */
export function valueOf(it: ConfigItem): { v: string; secret: boolean; missing?: string } {
  if (!it.cred) return { v: it.value ?? '', secret: false }
  const c = get<Credential>('credentials', it.cred)
  const raw = c ? getSecret(c.id) : undefined
  if (!c || raw === undefined) return { v: '', secret: true, missing: '引用的凭证不在了' }
  if (!it.part) return { v: raw, secret: true }
  try { const o = JSON.parse(raw) as Record<string, string>; return o[it.part] !== undefined ? { v: o[it.part], secret: true } : { v: '', secret: true, missing: `凭证里没有「${it.part}」` } } catch { return { v: '', secret: true, missing: '凭证不是好几样的' } }
}

/** .env 的一行：简单的原样写，别的加双引号转义（dotenv 认） */
const envLine = (k: string, v: string) => `${k}=${/^[\w./:@,+%-]*$/.test(v) ? v : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\$/g, '\\$')}"`}`

/** 写成文件内容；secrets：要从输出里抹掉的值 */
export function render(c: ProjectConfig): { text: string; secrets: string[]; problems: string[] } {
  const secrets: string[] = []
  const problems: string[] = []
  const vals: [string, string][] = []
  for (const it of c.items) {
    const x = valueOf(it)
    if (x.missing) problems.push(`${it.key}：${x.missing}`)
    if (x.secret && x.v.length >= 4) secrets.push(x.v)
    vals.push([it.key, x.v])
  }
  if (c.format === 'json') return { text: JSON.stringify(Object.fromEntries(vals), null, 2) + '\n', secrets, problems }
  const text = ['# >>> Opero 项目配置（这一段由 Opero 写，改请跟员工说或者在 Opero 里改）', ...vals.map(([k, v]) => envLine(k, v)), '# <<< Opero'].join('\n')
  return { text, secrets, problems }
}

/** 在一台上写配置文件的命令（内容经环境变量 OPERO_CFG 带过去，不进命令行） */
export function writeCmd(dir: string, c: ProjectConfig): string {
  const f = `${dir.replace(/\/+$/, '')}/${fileOf(c)}`
  const keys = c.items.map((x) => x.key).filter((k) => KEY_RE.test(k)).join('|')
  return [
    `f=${q(f)}; d=$(dirname "$f"); mkdir -p "$d" || exit 3; touch "$f" || exit 3`,
    c.format === 'json'
      ? 'printf "%s" "$OPERO_CFG" > "$f.opero"'
      // .env：去掉上次 Opero 写的那一段和同名的旧行，别的行原样留着，再把这次的接在后面
      : `awk -v keys=${q(keys)} 'BEGIN{n=split(keys,a,"|");for(i=1;i<=n;i++)k[a[i]]=1} /^# >>> Opero/{s=1;next} /^# <<< Opero/{s=0;next} s{next} {x=$0;sub(/^export[ \\t]+/,"",x);split(x,p,"=");if(p[1] in k)next;print}' "$f" > "$f.opero" && printf '%s\\n' "$OPERO_CFG" >> "$f.opero"`,
    `chown --reference=${q(dir)} "$f.opero" 2>/dev/null; chmod 600 "$f.opero" && mv -f "$f.opero" "$f" && echo OPERO_OK`,
  ].join('\n')
}

/** 写到这个环境的所有服务器；restart：有服务名的顺手重启 */
export async function apply(w: Workspace, d: Deploy, o: { restart?: boolean } = {}): Promise<{ ok: boolean; lines: string[] }> {
  const c = d.config
  if (!c?.items.length) return { ok: false, lines: ['这个环境还没有配置'] }
  if (!d.dir) return { ok: false, lines: ['这个环境没有部署目录，不知道写到哪'] }
  const r = render(c)
  if (r.problems.length) return { ok: false, lines: r.problems }
  const svc = o.restart ? serviceOf(w, d) : ''
  const lines: string[] = []
  let ok = true
  for (const id of d.servers) {
    const sv = get<Server>('servers', id)
    if (!sv) continue
    const x = await execOnEnv(sv, `${writeCmd(d.dir, c)}${svc ? `\nsystemctl restart ${q(svc)} && echo "已重启 ${svc}"` : ''}`, { OPERO_CFG: r.text }, 60_000)
    const done = x.out.includes('OPERO_OK')
    ok &&= done && x.code === 0
    lines.push(`${sv.name}：${done ? `写好了 ${d.dir}/${fileOf(c)}` : `没写成：${x.out.trim().split('\n').pop()?.slice(0, 200)}`}${svc && done ? (x.code === 0 ? `，重启了 ${svc}` : '，重启没成功') : ''}`)
  }
  return { ok, lines }
}

/** 发布前在一台上写（发布流程用）：没有配置返回 null */
export async function writeOn(sv: Server, d: Deploy): Promise<{ ok: boolean; msg: string } | null> {
  const c = d.config
  if (!c?.items.length || !d.dir) return null
  const r = render(c)
  if (r.problems.length) return { ok: false, msg: `项目配置有问题：${r.problems.join('；')}` }
  const x = await execOnEnv(sv, writeCmd(d.dir, c), { OPERO_CFG: r.text }, 60_000)
  return x.out.includes('OPERO_OK') ? { ok: true, msg: `写好了项目配置 ${fileOf(c)}（${c.items.length} 项）` } : { ok: false, msg: `项目配置没写成：${x.out.trim().split('\n').pop()?.slice(0, 200)}` }
}

/** 发完重启的服务（编译组件里设的） */
export function serviceOf(w: Workspace, d: Deploy): string {
  const builds = buildsOf(w)
  const b = d.build === 'none' ? undefined : d.build ? builds.find((x) => x.id === d.build) : builds.length === 1 ? builds[0] : undefined
  return (b?.service ?? '').replace(/[^A-Za-z0-9@._-]/g, '')
}

/** 给人 / 员工看的：秘密只给凭证名，不给值 */
export function view(d: Deploy) {
  const c = d.config ?? { items: [] }
  return {
    file: fileOf(c), format: c.format ?? 'env',
    items: c.items.map((it) => {
      const cr = it.cred ? get<Credential>('credentials', it.cred) : undefined
      const x = valueOf(it)
      return { key: it.key, note: it.note, ...(it.cred ? { secret: true, cred: it.cred, credName: cr?.name ?? '（已删掉）', part: it.part, missing: x.missing } : { value: it.value ?? '' }) }
    }),
  }
}
