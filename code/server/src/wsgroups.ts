// 项目分组：分组只是项目上的一个名字（Workspace.group），没有单独的分组表——挂上名字分组就有，组里没项目就没了。
//   能力做全（设 / 改名 / 解散 / 按仓库所属自动分），界面先只在「项目」页用（按分组加小标题），会话页项目栏不动。
//   员工用 project_group 工具（workspace_update 也能改单个项目的分组）。
import type { Workspace } from './types.ts'

export const cleanGroup = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 20)

/** 现在有哪些分组（按名字排），每组几个项目；没分组的单独算 */
export function list(ws: Workspace[]): { groups: { name: string; projects: { id: string; name: string }[] }[]; ungrouped: { id: string; name: string }[] } {
  const m = new Map<string, { id: string; name: string }[]>()
  const ungrouped: { id: string; name: string }[] = []
  for (const w of ws) {
    const it = { id: w.id, name: w.name }
    if (w.group) m.set(w.group, [...(m.get(w.group) ?? []), it])
    else ungrouped.push(it)
  }
  return { groups: [...m].sort(([a], [b]) => a.localeCompare(b, 'zh-CN')).map(([name, projects]) => ({ name, projects })), ungrouped }
}

/** 仓库所属（公司 / 组织）：仓库路径里仓库名前面的第一段；云效那种开头是组织编号的跳过它 */
export function ownerOf(repo: string): string {
  let p = String(repo ?? '').trim()
  const scp = /^[^@/]+@[^:/]+:(.+)$/.exec(p) // git@host:a/b.git
  if (scp) p = scp[1]
  else { try { p = new URL(p).pathname } catch { /* 本身就是路径 */ } }
  const segs = p.replace(/\.git$/, '').split('/').filter(Boolean)
  segs.pop() // 仓库名
  const s = segs.filter((x) => !/^[0-9a-f]{20,}$/i.test(x))
  return s[0] ?? ''
}

/** 自动分组的建议：只管还没分组的项目；同一所属至少 2 个才成组（一个就不必分） */
export function suggest(ws: Workspace[]): { group: string; projects: { id: string; name: string }[] }[] {
  const m = new Map<string, Workspace[]>()
  for (const w of ws) {
    if (w.group) continue
    const o = ownerOf(w.repo)
    if (o) m.set(o, [...(m.get(o) ?? []), w])
  }
  const taken = new Set(ws.map((w) => w.group).filter(Boolean))
  return [...m].filter(([o, l]) => l.length >= 2 || taken.has(o)).map(([group, l]) => ({ group, projects: l.map((w) => ({ id: w.id, name: w.name })) }))
}
