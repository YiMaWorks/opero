// 认日志里的问题：Opero（logwatch.ts）和 Agent（agent.ts 经 logtail.ts）用同一份，只用 JS 自带的东西，不 import 后台的模块。
//   records：多行合成一条（缩进的、at …、Caused by、异常类名那一行接在上一条后面）
//   levelOf：行首级别 / JSON level 认 ERROR、FATAL；关键词（Exception、Traceback、panic:）最多算「错误」
//   normalize：去掉时间、编号、IP、十六进制、引号里的内容 → 指纹
//   scanText：一段新内容 → 按指纹合并的问题（规则、排除词、「不管」都在这里算）
import crypto from 'node:crypto'

export type Level = 'critical' | 'high' | 'normal'
const RANK: Record<Level, number> = { normal: 1, high: 2, critical: 3 }
export interface Rule { id: string; name: string; match: string; level: Level; exclude?: string; on: boolean }
/** scanText 要的那几项（LogWatch 里的） */
export interface Rules { levelRule: boolean; rules: Rule[]; ignores: string[] }

const CONT = /^(\s|at |Caused by|\.\.\. \d+ more|Traceback|During handling|\}|\]|\)|[\w.$]+(Exception|Error|Throwable)(:|$))/
const HAS_TIME = /^(\[?\d{4}-\d{2}-\d{2}|\[?\d{2}:\d{2}:\d{2}|\w{3} [ \d]\d \d{2}:\d{2}|\d{10})/
/** 多行合成一条：缩进的、at …、Caused by 这些接在上一条后面 */
export function records(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '').slice(0, 8192)
    if (!line.trim()) continue
    if (out.length && CONT.test(line) && !HAS_TIME.test(line)) { if (out[out.length - 1].length < 6000) out[out.length - 1] += '\n' + line }
    else out.push(line)
  }
  return out
}

/** 行首级别 / JSON level 认出来的等级；关键词（Exception、Traceback、panic:）最多算错误 */
export function levelOf(rec: string): Level | null {
  const first = rec.split('\n')[0]
  if (first.startsWith('{')) {
    try {
      const j = JSON.parse(first)
      const v = String(j.level ?? j.severity ?? j.lvl ?? j.levelname ?? '').toLowerCase()
      if (/^(fatal|critical|panic|emerg|alert|crit)/.test(v) || Number(v) >= 60) return 'critical'
      if (/^(error|err|severe)/.test(v) || Number(v) === 50) return 'high'
      return null
    } catch { /* 不是 JSON，照文本看 */ }
  }
  const head = first.slice(0, 160)
  if (/(^|[\s[(|:])(FATAL|CRITICAL|PANIC|EMERG|ALERT|CRIT)([\s\])|:]|$)/.test(head) || /\[(fatal|critical|panic|emerg|crit)\]|level=(fatal|critical|panic)/i.test(head)) return 'critical'
  if (/(^|[\s[(|:])(ERROR|ERR|SEVERE)([\s\])|:]|$)/.test(head)) return 'high'
  if (/\[(error|err)\]|level=(error|err)\b/i.test(head)) return 'high'
  if (/Exception\b|Traceback \(most recent|panic:|Unhandled|Segmentation fault|OutOfMemoryError/.test(rec)) return 'high'
  return null
}

const ruleHit = (r: Rule, rec: string) => {
  const m = r.match.trim()
  if (!m) return false
  if (/^\/.+\/[a-z]*$/.test(m)) { try { const i = m.lastIndexOf('/'); return new RegExp(m.slice(1, i), m.slice(i + 1)).test(rec) } catch { return false } }
  return rec.toLowerCase().includes(m.toLowerCase())
}

/** 去掉时间、编号、IP、十六进制、引号里的内容：同一个错误每次都一样 */
export function normalize(first: string): string {
  return first
    .replace(/^\S*\d{2}[:\-/]\d{2}\S*(\s+\S*\d{2}:\d{2}\S*)?\s*/, '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '#')
    // 每次都不一样的：网址、文件 / 接口路径、长的随机串（令牌、单号）——不算进「是不是同一个问题」
    .replace(/[a-z][\w+.-]*:\/\/.*$/i, '#url') // 网址到行尾都不算（「Illegal character in path」这种网址里本身就带空格）
    .replace(/(^|[\s=:(,])\/[\w.\-/%~@+]+/g, '$1#path')
    .replace(/\b[\w-]{24,}\b/g, '#')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '#')
    .replace(/\b(0x)?[0-9a-f]{8,}\b/gi, '#')
    .replace(/(["'`]).*?\1/g, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

/** 同一个问题的指纹：规则名 + 去掉编号、时间、网址这些会变的部分后的第一行 */
export const fingerprint = (first: string, rule?: string) => crypto.createHash('sha1').update(`${rule ?? ''}|${normalize(first)}`).digest('hex').slice(0, 16)

export interface Hit { fp: string; title: string; level: Level; sample: string; count: number; rule?: string }
/** 一段新内容 → 按指纹合并的问题 */
export function scanText(text: string, w: Rules): Hit[] {
  const by = new Map<string, Hit>()
  const ign = w.ignores.map((x) => x.trim().toLowerCase()).filter(Boolean)
  for (const rec of records(text)) {
    const low = rec.toLowerCase()
    // 「以后不管这个」存的是去掉编号后的第一行：编号、时间变了也认得出
    const normLow = normalize(rec.split('\n')[0]).toLowerCase()
    if (ign.some((x) => low.includes(x) || normLow.includes(x))) continue
    let level: Level | null = w.levelRule ? levelOf(rec) : null
    let rule: string | undefined
    for (const r of w.rules) {
      if (!r.on || !ruleHit(r, rec)) continue
      if (r.exclude && r.exclude.split(/[,，\s]+/).filter(Boolean).some((x) => low.includes(x.toLowerCase()))) continue
      level = r.level
      rule = r.name
      break
    }
    if (!level) continue
    const first = rec.split('\n')[0]
    const norm = normalize(first)
    const fp = fingerprint(first, rule)
    const cur = by.get(fp)
    if (cur) { cur.count++; if (RANK[level] > RANK[cur.level]) cur.level = level; continue }
    // 标题：去掉开头的时间戳；MyBatis 这类「### Cause: …」去掉前面的 #，看着像句话
    const title = first.replace(/^\S*\d{2}[:\-/]\d{2}\S*(\s+\S*\d{2}:\d{2}\S*)?\s*/, '').replace(/^#+\s*/, '').trim().slice(0, 110) || norm.slice(0, 110)
    by.set(fp, { fp, title, level, sample: rec.slice(0, 4000), count: 1, rule })
  }
  return [...by.values()]
}

