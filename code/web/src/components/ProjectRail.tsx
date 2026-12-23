// 电脑网页「会话」页：左边菜单和会话列表之间一条窄栏，竖着列项目，点一个只看这个项目的员工（默认「全部」）。
// 宽度只放一个字，文字竖排、项目颜色，最多 6 个汉字 / 12 个英文（再长省略、悬停看全名）；
// 顺序：主人拖过的按拖的（存在设置 projOrder 里，换台电脑也一样），没排过的接在后面按最近有消息的排；右键「恢复按最近排」。
// 有员工没挂项目就多一格「其它」（固定最下面，「全部」固定最上面）。哪个项目里有员工在等你决定，格子右上角一个红点（按真实状态，处理完自动消失）。
// 手机网页和 App 不放。选的项目记在这台浏览器上。
import { useEffect, useRef, useState } from 'react'
import type { Employee, Session, Workspace } from '../types'
import { projColor } from '../projColor'
import { setSettings, toast, useStore } from '../store'

export type ProjFilter = string // 'all' | 项目 id | 'none'（没挂项目的）
export const PROJ_FILTER_KEY = 'opero.projFilter'

export function ProjectRail({ sessions, employees, workspaces, value, onChange }: {
  sessions: Session[]; employees: Employee[]; workspaces: Workspace[]; value: ProjFilter; onChange: (v: ProjFilter) => void
}) {
  const order = useStore((s) => s.settings.projOrder) ?? []
  const { ranked, waiting, noneLatest, noneWaiting } = rankProjects(sessions, employees, workspaces, order)

  // ---- 拖动排序：按住移过 5 像素才算拖（不然就是点一下选它）；拖的过程放 ref，松手存进设置 ----
  const drag = useRef<{ id: string; y: number; moved: boolean; list: string[] } | null>(null)
  const [, redraw] = useState(0)
  const ids = drag.current?.moved ? drag.current.list : ranked.map((w) => w.id)
  const byId = new Map(ranked.map((w) => [w.id, w]))
  const down = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return
    drag.current = { id, y: e.clientY, moved: false, list: ranked.map((w) => w.id) }
  }
  const move = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    if (!d.moved) {
      if (Math.abs(e.clientY - d.y) < 5) return
      d.moved = true
      ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
    }
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-proj]')
    const to = el ? d.list.indexOf(el.dataset.proj!) : -1
    const from = d.list.indexOf(d.id)
    if (to < 0 || to === from) return
    const l = d.list.slice()
    l.splice(from, 1)
    l.splice(to, 0, d.id)
    d.list = l
    redraw((x) => x + 1)
  }
  const up = () => {
    const d = drag.current
    drag.current = null
    if (d?.moved) { setSettings({ projOrder: d.list }); redraw((x) => x + 1) }
  }

  // ---- 右键：恢复按最近排 ----
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('keydown', close)
    return () => { window.removeEventListener('click', close); window.removeEventListener('keydown', close) }
  }, [menu])

  const item = (id: ProjFilter, label: string, color: string, dot: boolean, title: string, draggable: boolean) => (
    <button key={id} type="button" data-proj={draggable ? id : undefined}
      className={'prail-item' + (value === id ? ' on' : '') + (drag.current?.moved && drag.current.id === id ? ' dragging' : '')}
      style={{ ['--pc' as string]: color }}
      title={(dot ? `${title}（有员工在等你决定）` : title) + (draggable ? ' · 按住上下拖可以调顺序' : '')}
      onPointerDown={draggable ? (e) => down(e, id) : undefined}
      onClick={() => { if (!drag.current?.moved) onChange(id) }}>
      <span className="prail-text" data-no-i18n={id !== 'all' && id !== 'none' ? '' : undefined}>{label}</span>
      {dot && <i className="prail-dot" />}
    </button>
  )
  return (
    <nav className="prail" aria-label="按项目看会话" onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; redraw((x) => x + 1) }}
      onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }) }}>
      {item('all', '全部', 'var(--primary)', value !== 'all' && (waiting.size > 0 || noneWaiting), '全部员工', false)}
      {ids.map((id) => { const w = byId.get(id)!; return w && item(w.id, w.name, projColor(w.id, workspaces), waiting.has(w.id), `项目：${w.name}`, true) })}
      {noneLatest >= 0 && item('none', '其它', 'var(--sub)', noneWaiting, '没挂项目的员工', false)}
      {menu && (
        <div className="ctx prail-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          <button disabled={!order.length} onClick={() => { setSettings({ projOrder: [] }); setMenu(null); toast('已恢复按最近有消息的排') }}>恢复按最近排</button>
          {!order.length && <small>{'现在就是按最近排的；按住项目上下拖可以自己排'}</small>}
        </div>
      )}
    </nav>
  )
}

/** 项目的顺序（项目栏和会话列表「按项目分组」共用）：主人拖过的按拖的，没排过的按最近有消息的；顺带算出哪些项目有员工在等你决定 */
export function rankProjects(sessions: Session[], employees: Employee[], workspaces: Workspace[], order: string[]) {
  const empOf = new Map(employees.map((e) => [e.id, e]))
  const latest = new Map<string, number>()
  const waiting = new Set<string>()
  let noneLatest = -1
  let noneWaiting = false
  for (const s of sessions) {
    const e = empOf.get(s.employee)
    if (!e) continue
    const ts = s.ts ?? 0
    if (e.workspace && workspaces.some((w) => w.id === e.workspace)) {
      latest.set(e.workspace, Math.max(latest.get(e.workspace) ?? 0, ts))
      if (s.waiting) waiting.add(e.workspace)
    } else {
      noneLatest = Math.max(noneLatest, ts)
      if (s.waiting) noneWaiting = true
    }
  }
  const has = workspaces.filter((w) => latest.has(w.id))
  const ranked = [
    ...order.map((id) => has.find((w) => w.id === id)).filter((w): w is Workspace => !!w),
    ...has.filter((w) => !order.includes(w.id)).sort((a, b) => (latest.get(b.id) ?? 0) - (latest.get(a.id) ?? 0)),
  ]
  return { ranked, waiting, noneLatest, noneWaiting, latest }
}

/** 会话按选的项目筛（全部 / 某个项目 / 没挂项目的） */
export function filterByProject(sessions: Session[], employees: Employee[], workspaces: Workspace[], v: ProjFilter): Session[] {
  if (v === 'all') return sessions
  const empOf = new Map(employees.map((e) => [e.id, e]))
  return sessions.filter((s) => {
    const ws = empOf.get(s.employee)?.workspace
    const known = !!ws && workspaces.some((w) => w.id === ws)
    return v === 'none' ? !known : ws === v
  })
}
