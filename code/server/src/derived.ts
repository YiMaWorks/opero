// 派生凭证：员工要的新账号 / 新密钥，能用现有权限开的，由 Opero 生成、直接存进保险箱，员工只拿名字用（{{secret:名字}}），看不到值。
//   db      用员工能用的管理员库账号建库 + 只管这个库的专用账号（MySQL / MariaDB / PostgreSQL），存成数据库凭证、接进「数据」
//   secret  随机密钥（JWT_SECRET、SESSION_SECRET、签名盐…），存成「其它」凭证
//   ssh     SSH 密钥对（ed25519）：公钥写进目标服务器那个用户的 authorized_keys，私钥存成「服务器 · SSH 私钥」凭证
//   deploy  代码仓库的部署密钥：用项目的仓库令牌调平台接口（GitHub / GitLab / Gitee / Gitea）挂到仓库上（默认只读），私钥存成凭证
//   android 安卓签名证书：Opero 用 JDK 的 keytool 生成（PKCS12、RSA 2048、100 年），存成「签名证书 · 安卓签名」，发布时直接签
// 每个派生凭证在 meta 里记：derived（哪种）、parent（从哪个凭证开的）、by（谁要的）、ws（给哪个项目）。
// 管到底：rotate 换密码（库里一起改）；删凭证时可以顺手删掉库里的账号（库和数据不动）。
// 说明见 docs/需求-员工自己开凭证.md。
import crypto from 'node:crypto'
import { all, get, put, uid } from './db.ts'
import { emit } from './bus.ts'
import { getSecret, setSecret } from './vault.ts'
import { runQuery, schemaOf } from './dbconn.ts'
import { DEFAULT_PORT, testCred } from './creds.ts'
import { execOn } from './ssh.ts'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { cfg } from './config.ts'
import { signCache, toolsPrelude, type SignSecret } from './signing.ts'
import type { Credential, DataSource, Employee, Server, Workspace } from './types.ts'

const put1 = <T extends { id: string }>(coll: Parameters<typeof put>[0], x: T) => { put(coll, x); emit({ t: 'put', coll, item: { ...x } }); return x }
/** 密码 / 密钥：只用字母数字，写进 SQL、.env、URL 都不用转义 */
export function genSecret(len = 28): string {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const b = crypto.randomBytes(len * 2)
  let s = ''
  for (let i = 0; i < b.length && s.length < len; i++) if (b[i] < 248) s += A[b[i] % A.length] // 248 = 4 × 62 以内，去掉偏差
  return s.length === len ? s : genSecret(len)
}

export const DB_KINDS = ['MySQL', 'MariaDB', 'PostgreSQL'] as const
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
export type Access = 'rw' | 'ro'

/** 管理员账号对应的库连接（接进了「数据」的用那个；没接的照凭证拼一个） */
export function adminSource(admin: Credential): DataSource {
  const ds = all<DataSource>('dataSources').find((d) => d.credential === admin.id)
  if (ds) return { ...ds, db: '' }
  const m = admin.meta ?? {}
  return { id: `tmp-${admin.id}`, name: admin.name, kind: admin.kind as DataSource['kind'], env: admin.env, host: m.host ?? '', port: Number(m.port) || DEFAULT_PORT[admin.kind], db: '', user: admin.user ?? '', credential: admin.id, writable: true, tables: [] }
}

/** 建库、建账号的语句（password 只有字母数字）。PostgreSQL 的分两段：在默认库跑的、连到新库里跑的 */
export function dbSql(kind: string, db: string, user: string, password: string, access: Access, dbExists: boolean): { main: string[]; inDb: string[] } {
  if (!IDENT.test(db) || !IDENT.test(user)) throw new Error('库名、账号名只能用字母、数字、下划线，字母开头')
  if (!/^[A-Za-z0-9]+$/.test(password)) throw new Error('密码只能是字母数字')
  if (kind === 'MySQL' || kind === 'MariaDB') {
    const grant = access === 'rw' ? 'ALL PRIVILEGES' : 'SELECT, SHOW VIEW'
    return {
      main: [
        `CREATE DATABASE IF NOT EXISTS \`${db}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
        `CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`,
        `GRANT ${grant} ON \`${db}\`.* TO '${user}'@'%'`,
      ],
      inDb: [],
    }
  }
  if (kind === 'PostgreSQL') {
    const main = [`CREATE ROLE "${user}" LOGIN PASSWORD '${password}'`]
    if (!dbExists && access === 'rw') return { main: [...main, `CREATE DATABASE "${db}" OWNER "${user}"`], inDb: [] }
    if (!dbExists) main.push(`CREATE DATABASE "${db}"`)
    main.push(`GRANT CONNECT ON DATABASE "${db}" TO "${user}"`)
    const inDb = access === 'rw'
      ? [`GRANT USAGE, CREATE ON SCHEMA public TO "${user}"`, `GRANT ALL ON ALL TABLES IN SCHEMA public TO "${user}"`, `GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${user}"`, `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO "${user}"`, `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO "${user}"`]
      : [`GRANT USAGE ON SCHEMA public TO "${user}"`, `GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${user}"`, `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "${user}"`]
    return { main, inDb }
  }
  throw new Error(`${kind} 还不能自动建账号（现在支持 MySQL、MariaDB、PostgreSQL）`)
}
const rotateSql = (kind: string, user: string, password: string) =>
  kind === 'PostgreSQL' ? `ALTER ROLE "${user}" PASSWORD '${password}'` : `ALTER USER '${user}'@'%' IDENTIFIED BY '${password}'`
const dropSql = (kind: string, user: string) => (kind === 'PostgreSQL' ? `DROP ROLE IF EXISTS "${user}"` : `DROP USER IF EXISTS '${user}'@'%'`)
/** 给人看的（密码打码） */
export const showSql = (list: string[], password: string) => list.map((s) => s.split(password).join('••••••')).join(';\n')

async function exists(ds: DataSource, what: 'db' | 'user', name: string): Promise<boolean> {
  const sql = ds.kind === 'PostgreSQL'
    ? what === 'db' ? `SELECT 1 FROM pg_database WHERE datname = '${name}'` : `SELECT 1 FROM pg_roles WHERE rolname = '${name}'`
    : what === 'db' ? `SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${name}'` : `SELECT 1 FROM mysql.user WHERE User = '${name}'`
  // 有的云数据库不让普通高权限账号读 mysql.user：查不了就当没有（真有的话下面建的时候会报错）
  try { return (await runQuery(ds, sql)).total > 0 } catch { return false }
}

/** 照员工给的说法查清楚要建什么（建之前给主人看的卡片也用它） */
export async function planDb(o: { admin: Credential; db: string; user: string; access: Access }) {
  if (o.admin.group !== '数据库' || !(DB_KINDS as readonly string[]).includes(o.admin.kind)) throw new Error(`「${o.admin.name}」不是 MySQL / MariaDB / PostgreSQL 的库账号`)
  const ds = adminSource(o.admin)
  if (!IDENT.test(o.db) || !IDENT.test(o.user)) throw new Error('库名、账号名只能用字母、数字、下划线，字母开头')
  const [dbExists, userExists] = await Promise.all([exists(ds, 'db', o.db), exists(ds, 'user', o.user)])
  if (userExists) throw new Error(`库里已经有账号 ${o.user}：换一个名字；要是这个账号是 Opero 开的、想换密码，用 rotate`)
  return { ds, dbExists }
}

/** 建库 + 专用账号，存成凭证（接进「数据」、测一次、开给要的员工） */
export async function createDb(o: { admin: Credential; db: string; user: string; access: Access; name?: string; by?: Employee; ws?: string }): Promise<Credential> {
  const { ds, dbExists } = await planDb(o)
  const password = genSecret()
  const { main, inDb } = dbSql(ds.kind, o.db, o.user, password, o.access, dbExists)
  for (const s of main) await runQuery(ds, s, { write: true })
  for (const s of inDb) await runQuery(ds, s, { write: true, db: o.db })
  const m = o.admin.meta ?? {}
  const meta: Record<string, string> = { host: m.host ?? ds.host, port: String(m.port ?? ds.port ?? ''), db: o.db, derived: 'db', parent: o.admin.id, access: o.access, ...(o.by ? { by: o.by.id } : {}), ...(o.ws ? { ws: o.ws } : {}) }
  const t = await testCred({ group: '数据库', kind: o.admin.kind, meta, user: o.user }, password)
  const cred: Credential = {
    id: uid('cr'), name: (o.name?.trim() || `${o.admin.kind} · ${meta.host}/${o.db}`).slice(0, 80), group: '数据库', kind: o.admin.kind, env: o.admin.env, meta, user: o.user,
    test: { ok: t.ok, msg: t.msg, at: Date.now(), details: t.details }, updated: new Date().toLocaleString('zh-CN', { hour12: false }).slice(0, 16), aiAllowed: true,
  }
  setSecret(cred.id, password)
  put1('credentials', cred)
  const src: DataSource = { id: uid('ds'), name: cred.name, kind: cred.kind as DataSource['kind'], env: cred.env, host: meta.host, port: Number(meta.port) || undefined, db: o.db, user: o.user, credential: cred.id, writable: o.access === 'rw', tables: [] }
  put1('dataSources', src)
  if (t.ok) schemaOf(src).then((sc) => { const cur = get<DataSource>('dataSources', src.id); if (cur) put1('dataSources', { ...cur, ...sc }) }).catch(() => {})
  if (o.by) grant(o.by, cred.id)
  return cred
}

/** 随机密钥，存成「其它」凭证 */
export function createSecret(o: { name: string; length?: number; note?: string; env?: string; by?: Employee; ws?: string }): Credential {
  const name = o.name.trim().slice(0, 80)
  if (!name) throw new Error('要起个名字（比如「cuoti · JWT_SECRET」）')
  if (all<Credential>('credentials').some((c) => c.name === name)) throw new Error(`已经有叫「${name}」的凭证了：换个名字；要换值用 rotate`)
  const len = Math.max(16, Math.min(128, Math.round(Number(o.length) || 40)))
  const cred: Credential = {
    id: uid('cr'), name, group: '其它', kind: '随机密钥', env: o.env || '生产',
    meta: { derived: 'secret', length: String(len), ...(o.note ? { note: o.note.slice(0, 200) } : {}), ...(o.by ? { by: o.by.id } : {}), ...(o.ws ? { ws: o.ws } : {}) },
    updated: new Date().toLocaleString('zh-CN', { hour12: false }).slice(0, 16), aiAllowed: true,
  }
  setSecret(cred.id, genSecret(len))
  put1('credentials', cred)
  if (o.by) grant(o.by, cred.id)
  return cred
}

// ---------- SSH 密钥 ----------
const sshStr = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }
/** ed25519 密钥对，私钥是 OpenSSH 格式（ssh / git 都认），公钥一行（带 comment，删的时候按它找） */
export function sshKeyPair(comment: string): { privateKey: string; publicKey: string; blob: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pub = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32)
  const seed = (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).subarray(-32)
  const type = Buffer.from('ssh-ed25519')
  const blob = Buffer.concat([sshStr(type), sshStr(pub)])
  const check = crypto.randomBytes(4)
  let priv = Buffer.concat([check, check, sshStr(type), sshStr(pub), sshStr(Buffer.concat([seed, pub])), sshStr(Buffer.from(comment))])
  for (let i = 1; priv.length % 8; i++) priv = Buffer.concat([priv, Buffer.from([i])])
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), sshStr(Buffer.from('none')), sshStr(Buffer.from('none')), sshStr(Buffer.alloc(0)), Buffer.from([0, 0, 0, 1]), sshStr(blob), sshStr(priv)])
  const b64 = body.toString('base64').replace(/.{70}/g, '$&\n').replace(/\n$/, '')
  return { privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`, publicKey: `ssh-ed25519 ${blob.toString('base64')} ${comment}`, blob: blob.toString('base64') }
}
const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i
const shq = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`
/** 在目标机上给 user 加 / 去一把公钥（只读改 authorized_keys，不动别的行） */
export function authKeysCmd(user: string, add: string | null, removeBlob: string | null): string {
  if (!USER_RE.test(user)) throw new Error('登录用户名不对')
  return [
    `u=${shq(user)}; h=$(getent passwd "$u" | cut -d: -f6); [ -n "$h" ] || { echo "这台上没有用户 $u"; exit 3; }`,
    'f="$h/.ssh/authorized_keys"; mkdir -p "$h/.ssh" && chmod 700 "$h/.ssh" && touch "$f" && chmod 600 "$f" || exit 4',
    ...(removeBlob ? [`grep -vF ${shq(removeBlob)} "$f" > "$f.opero" ; cat "$f.opero" > "$f"; rm -f "$f.opero"`] : []),
    ...(add ? [`grep -qF ${shq(add.split(' ')[1])} "$f" || printf '%s\\n' ${shq(add)} >> "$f"`] : []),
    'chown "$u" "$h/.ssh" "$f" 2>/dev/null; echo OPERO_OK',
  ].join('\n')
}
async function authKeys(sv: Server, user: string, add: string | null, removeBlob: string | null) {
  const r = await execOn(sv, authKeysCmd(user, add, removeBlob), 30_000)
  if (!r.out.includes('OPERO_OK')) throw new Error(`改「${sv.name}」的 authorized_keys 没成功：${r.out.trim().split('\n').pop()?.slice(0, 200) ?? r.code}`)
}
const stamp = () => new Date().toLocaleString('zh-CN', { hour12: false }).slice(0, 16)

/** SSH 密钥：公钥挂到目标机 user 上，私钥存成「服务器 · SSH 私钥」凭证（地址、端口照那台） */
export async function createSsh(o: { target: Server; user?: string; name?: string; by?: Employee; ws?: string }): Promise<Credential> {
  const user = (o.user || o.target.user || 'root').trim()
  const id = uid('cr')
  const pair = sshKeyPair(`opero-${id}`)
  await authKeys(o.target, user, pair.publicKey, null)
  const meta: Record<string, string> = { host: o.target.ip, port: String(o.target.port || 22), derived: 'ssh', parent: o.target.id, blob: pair.blob, ...(o.by ? { by: o.by.id } : {}), ...(o.ws ? { ws: o.ws } : {}) }
  const t = await testCred({ group: '服务器', kind: 'SSH 私钥', meta, user }, pair.privateKey).catch((e) => ({ ok: false, msg: (e as Error).message, details: undefined }))
  const cred: Credential = { id, name: (o.name?.trim() || `SSH · ${user}@${o.target.name}`).slice(0, 80), group: '服务器', kind: 'SSH 私钥', env: o.target.env, meta, user, test: { ok: t.ok, msg: t.msg, at: Date.now(), details: t.details }, updated: stamp(), aiAllowed: true }
  setSecret(id, pair.privateKey)
  put1('credentials', cred)
  if (o.by) grant(o.by, id)
  return cred
}

// ---------- 代码仓库的部署密钥 ----------
interface RepoRef { kind: string; api: string; path: string; owner: string; name: string; host: string; token: string; sshUrl: string }
function repoRef(w: Workspace): RepoRef {
  const cred = w.credential ? get<Credential>('credentials', w.credential) : undefined
  const token = cred ? getSecret(cred.id)?.trim() ?? '' : ''
  if (!cred || !token) throw new Error('这个项目没有仓库令牌，建不了部署密钥')
  const u = new URL(w.repo)
  const p = u.pathname.replace(/^\/+/, '').replace(/\.git$/, '')
  const parts = p.split('/')
  const host = u.hostname
  const kind = /github\.com$/i.test(host) ? 'GitHub' : /gitee\.com$/i.test(host) ? 'Gitee' : cred.kind
  const api = kind === 'GitHub' ? 'https://api.github.com' : kind === 'Gitee' ? 'https://gitee.com/api/v5' : kind === 'GitLab' ? `${u.origin}/api/v4` : kind === 'Gitea' ? `${u.origin}/api/v1` : ''
  if (!api) throw new Error(`${cred.kind} 还不能自动建部署密钥（现在支持 GitHub、GitLab、Gitee、Gitea）：服务器上拉代码先用项目的令牌`)
  return { kind, api, path: p, owner: parts.slice(0, -1).join('/'), name: parts[parts.length - 1], host, token, sshUrl: `git@${host}:${p}.git` }
}
async function repoApi(r: RepoRef, method: string, sub: string, body?: unknown): Promise<any> {
  const url = r.kind === 'GitLab' ? `${r.api}/projects/${encodeURIComponent(r.path)}${sub}` : `${r.api}/repos/${r.owner}/${r.name}${sub}${r.kind === 'Gitee' ? `${sub.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(r.token)}` : ''}`
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'Opero', Accept: 'application/json' }
  if (r.kind === 'GitHub') Object.assign(headers, { Authorization: `Bearer ${r.token}`, Accept: 'application/vnd.github+json' })
  if (r.kind === 'GitLab') headers['PRIVATE-TOKEN'] = r.token
  if (r.kind === 'Gitea') headers.Authorization = `token ${r.token}`
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) })
  const text = await res.text()
  if (!res.ok) throw new Error(`${r.kind} 接口报错 ${res.status}：${text.replace(r.token, '••••').slice(0, 200)}${res.status === 403 || res.status === 401 ? '（仓库令牌要有管理这个仓库部署密钥的权限）' : ''}`)
  try { return text ? JSON.parse(text) : {} } catch { return {} }
}
const deployBody = (r: RepoRef, title: string, key: string, write: boolean) =>
  r.kind === 'GitLab' ? { title, key, can_push: write } : r.kind === 'Gitee' ? { title, key } : { title, key, read_only: !write }

/** 部署密钥：挂到项目的仓库上（默认只读），私钥存成「代码仓库 · 部署密钥」凭证 */
export async function createDeployKey(o: { w: Workspace; write?: boolean; name?: string; by?: Employee }): Promise<Credential> {
  const r = repoRef(o.w)
  if (o.write && r.kind === 'Gitee') throw new Error('Gitee 的部署密钥只能只读')
  const id = uid('cr')
  const pair = sshKeyPair(`opero-${id}`)
  const res = await repoApi(r, 'POST', r.kind === 'GitLab' ? '/deploy_keys' : '/keys', deployBody(r, `Opero · ${o.name?.trim() || o.w.name}`, pair.publicKey, !!o.write))
  const meta: Record<string, string> = { derived: 'deploy', parent: o.w.credential!, ws: o.w.id, repo: o.w.repo, sshUrl: r.sshUrl, keyId: String(res.id ?? ''), write: o.write ? '1' : '', ...(o.by ? { by: o.by.id } : {}) }
  const cred: Credential = { id, name: (o.name?.trim() || `部署密钥 · ${r.path}`).slice(0, 80), group: '代码仓库', kind: '部署密钥', env: '生产', meta, user: 'git', test: { ok: true, msg: `已挂到 ${r.path}（${o.write ? '能推送' : '只读'}）`, at: Date.now() }, updated: stamp(), aiAllowed: true }
  setSecret(id, pair.privateKey)
  put1('credentials', cred)
  if (o.by) grant(o.by, id)
  return cred
}

// ---------- 安卓签名证书 ----------
/** 用 keytool 生成（这台没有 JDK 就照签名那套下一份到缓存）；密码随机、只经环境变量 */
export function createAndroidKeystore(o: { name?: string; alias?: string; cn?: string; by?: Employee; ws?: string }): Credential {
  const alias = (o.alias || 'release').trim()
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(alias)) throw new Error('别名只能用字母、数字、._-')
  const cn = (o.cn || 'Opero').replace(/[",\\=+<>#;]/g, ' ').trim().slice(0, 60) || 'Opero'
  const dir = fs.mkdtempSync(path.join(cfg.data, 'tmp-ks-'))
  try {
    const pass = genSecret(24)
    const f = path.join(dir, 'release.p12')
    const script = `${toolsPrelude(signCache({ id: 'local' } as Server))}
need_jdk
"$JBIN/keytool" -genkeypair -keystore ${shq(f)} -storetype PKCS12 -alias ${shq(alias)} -keyalg RSA -keysize 2048 -validity 36500 -storepass:env OPERO_KS_PASS -keypass:env OPERO_KS_PASS -dname ${shq(`CN=${cn}`)} >&2 && echo OPERO_OK`
    const r = spawnSync('bash', ['-c', script], { env: { ...process.env, OPERO_KS_PASS: pass }, encoding: 'utf8', timeout: 600_000 })
    if (!String(r.stdout).includes('OPERO_OK') || !fs.existsSync(f)) throw new Error(`生成签名证书失败：${String(r.stderr || r.stdout).trim().split('\n').pop()?.slice(0, 200)}`)
    const secret: SignSecret = { type: 'android', keystore: fs.readFileSync(f).toString('base64'), storePass: pass, alias, keyPass: pass }
    const cred: Credential = { id: uid('cr'), name: (o.name?.trim() || `安卓签名 · ${cn}`).slice(0, 80), group: '签名证书', kind: '安卓签名', env: '生产', meta: { derived: 'android', alias, ...(o.by ? { by: o.by.id } : {}), ...(o.ws ? { ws: o.ws } : {}) }, test: { ok: true, msg: `RSA 2048 · 别名 ${alias} · 有效 100 年`, at: Date.now() }, updated: stamp(), aiAllowed: true }
    setSecret(cred.id, JSON.stringify(secret))
    put1('credentials', cred)
    if (o.by) grant(o.by, cred.id)
    return cred
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

/** 换密码 / 换值：库账号在库里一起改（用开它的那个管理员账号）；SSH / 部署密钥换一对新的、旧的摘掉 */
export async function rotate(cred: Credential): Promise<Credential> {
  const m = cred.meta ?? {}
  if (m.derived === 'android') throw new Error('签名证书不能换：换了以后已经装了这个 App 的手机装不上新版本')
  if (m.derived === 'ssh') {
    const sv = m.parent ? get<Server>('servers', m.parent) : undefined
    if (!sv) throw new Error('那台服务器不在了，换不了')
    const pair = sshKeyPair(`opero-${cred.id}`)
    await authKeys(sv, cred.user ?? 'root', pair.publicKey, m.blob ?? null)
    setSecret(cred.id, pair.privateKey)
    return put1('credentials', { ...cred, meta: { ...m, blob: pair.blob }, updated: stamp() })
  }
  if (m.derived === 'deploy') {
    const w = m.ws ? get<Workspace>('workspaces', m.ws) : undefined
    if (!w) throw new Error('那个项目不在了，换不了')
    const r = repoRef(w)
    const pair = sshKeyPair(`opero-${cred.id}`)
    const res = await repoApi(r, 'POST', r.kind === 'GitLab' ? '/deploy_keys' : '/keys', deployBody(r, `Opero · ${cred.name}`, pair.publicKey, m.write === '1'))
    if (m.keyId) await repoApi(r, 'DELETE', `${r.kind === 'GitLab' ? '/deploy_keys' : '/keys'}/${m.keyId}`).catch(() => {})
    setSecret(cred.id, pair.privateKey)
    return put1('credentials', { ...cred, meta: { ...m, keyId: String(res.id ?? '') }, updated: stamp() })
  }
  if (m.derived === 'secret') { setSecret(cred.id, genSecret(Number(m.length) || 40)); return put1('credentials', { ...cred, updated: new Date().toLocaleString('zh-CN', { hour12: false }).slice(0, 16) }) }
  if (m.derived !== 'db') throw new Error('这个凭证不是 Opero 开的，换不了：到「凭证」里改')
  const admin = m.parent ? get<Credential>('credentials', m.parent) : undefined
  if (!admin || !getSecret(admin.id)) throw new Error('开它的那个管理员账号不在了，换不了')
  const password = genSecret()
  await runQuery(adminSource(admin), rotateSql(cred.kind, cred.user ?? '', password), { write: true })
  setSecret(cred.id, password)
  const t = await testCred({ group: cred.group, kind: cred.kind, meta: cred.meta, user: cred.user }, password)
  return put1('credentials', { ...cred, test: { ok: t.ok, msg: t.msg, at: Date.now(), details: t.details }, updated: new Date().toLocaleString('zh-CN', { hour12: false }).slice(0, 16) })
}

/** 删凭证前：库账号顺手从库里删掉（库和数据不动）；返回说明 */
export async function cleanup(cred: Credential): Promise<string> {
  const m = cred.meta ?? {}
  if (m.derived === 'ssh') {
    const sv = m.parent ? get<Server>('servers', m.parent) : undefined
    if (!sv || !m.blob) return '那台服务器不在了，公钥没摘'
    await authKeys(sv, cred.user ?? 'root', null, m.blob)
    return `已从「${sv.name}」的 ${cred.user} 上摘掉这把公钥`
  }
  if (m.derived === 'deploy') {
    const w = m.ws ? get<Workspace>('workspaces', m.ws) : undefined
    if (!w || !m.keyId) return '项目不在了，部署密钥没从仓库上摘'
    const r = repoRef(w)
    await repoApi(r, 'DELETE', `${r.kind === 'GitLab' ? '/deploy_keys' : '/keys'}/${m.keyId}`)
    return `已从仓库 ${r.path} 上摘掉部署密钥`
  }
  if (m.derived !== 'db' || !cred.user) return ''
  const admin = m.parent ? get<Credential>('credentials', m.parent) : undefined
  if (!admin || !getSecret(admin.id)) return `开它的管理员账号不在了，库里的账号 ${cred.user} 没删，要自己去删`
  await runQuery(adminSource(admin), dropSql(cred.kind, cred.user), { write: true })
  return `已从库里删掉账号 ${cred.user}（库 ${m.db} 和数据都没动）`
}

function grant(e: Employee, id: string) {
  const cur = get<Employee>('employees', e.id) ?? e
  if (!cur.creds?.includes(id)) put1('employees', { ...cur, creds: [...(cur.creds ?? []), id] })
}

/** 凭证列表上显示的「从哪来」 */
export function originOf(c: Credential): string {
  const m = c.meta ?? {}
  if (!m.derived) return ''
  const p = m.parent ? get<Credential>('credentials', m.parent)?.name : ''
  const by = m.by ? get<Employee>('employees', m.by)?.name : ''
  const what = m.derived === 'db' ? `用「${p ?? '已删的账号'}」开的${m.access === 'ro' ? '只读' : '读写'}账号`
    : m.derived === 'ssh' ? `挂在「${get<Server>('servers', m.parent ?? '')?.name ?? '已删的服务器'}」上的 SSH 密钥`
      : m.derived === 'deploy' ? `${m.write ? '能推送' : '只读'}的部署密钥` : m.derived === 'android' ? 'Opero 生成的签名证书' : '随机生成'
  return [what, by && `${by} 要的`].filter(Boolean).join(' · ')
}
