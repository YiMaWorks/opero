// 会话列表：像微信。置顶的在最上面（底色稍深，多了能折叠），其余按最近时间排；
// 要你处理的不单列一块，只在预览前面加红字「[要你确认]」+ 未读。长按（电脑右键）：置顶 / 免打扰。
// 右上角能换显示方式（记在这台设备上）：「最近聊天」（默认，就是上面这样；电脑上左边还有项目栏）/「按项目分组」（一个列表，按项目分段、能折叠）。
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Employee, Session } from '../types'
import { badgeOf, empName, setSettings, toast, useStore } from '../store'
import { Avatar } from './Avatar'
import { Wordmark } from './brand'
import { IconBellOff, IconCheck, IconChevron, IconGroupView, IconHandSort, IconListView, IconPalette, IconPlus, IconRecent, IconSearch, IconToTop } from './icons'
import { projColor } from '../projColor'
import { rankProjects } from './ProjectRail'
import { Sheet } from './ui'

export type ListMode = 'recent' | 'project'
export const LIST_MODE_KEY = 'opero.slistMode'
const FOLD_KEY = 'opero.slistFold'
const MODES: { value: ListMode; label: string; desc: string }[] = [
  { value: 'recent', label: '最近聊天', desc: '按最近消息排（默认）' },
  { value: 'project', label: '按项目分组', desc: '同一个项目的员工排在一起，能折叠' },
]

interface Props {
  sessions: Session[]
  current: string | null
  mobile: boolean
  onOpen: (id: string) => void
  onPin: (id: string) => void
  onMute: (id: string) => void
  onSearch: () => void
  onNew: () => void
  onTheme: () => void
  mode?: ListMode
  onMode?: (m: ListMode) => void
}

const FOLD_AT = 4 // 置顶超过这么多个就可以折叠

export function SessionList({ sessions, current, mobile, onOpen, onPin, onMute, onSearch, onNew, onTheme, mode = 'recent', onMode }: Props) {
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [modeMenu, setModeMenu] = useState(false)
  const [folded, setFolded] = useState(false)
  const sorted = [...sessions].sort((a, b) => b.ts - a.ts)
  const pinned = sorted.filter((s) => s.pinned)
  const rest = sorted.filter((s) => !s.pinned)
  const canFold = pinned.length >= FOLD_AT

  const openMenu = (id: string, x: number, y: number) => setMenu({ id, x, y })
  const menuSession = menu ? sessions.find((s) => s.id === menu.id) : null
  const employees = useStore((st) => st.employees)
  const menuMuted = menuSession ? employees.find((x) => x.id === menuSession.employee)?.notify === 'none' : false

  return (
    <section className="slist">
      {mobile ? (
        <header className="slist-head m">
          <span className="head-side"><button className="icon-btn" aria-label="换风格" onClick={onTheme}><IconPalette /></button></span>
          <span className="head-title"><Wordmark size={22} live onWaiting={() => { const w = sessions.find((x) => x.waiting); if (w) onOpen(w.id) }} /></span>
          <span className="head-side right">
            {onMode && <ModeButton mode={mode} open={modeMenu} setOpen={setModeMenu} onMode={onMode} />}
            <button className="icon-btn" aria-label="搜索" onClick={onSearch}><IconSearch /></button>
            <button className="icon-btn" aria-label="找员工聊" onClick={onNew}><IconPlus /></button>
          </span>
        </header>
      ) : (
        <header className="slist-head">
          <button className="search" onClick={onSearch}><IconSearch /><span>搜索员工、聊天记录、项目</span></button>
          {onMode && <ModeButton mode={mode} open={modeMenu} setOpen={setModeMenu} onMode={onMode} boxed />}
          <button className="icon-btn boxed" aria-label="找员工聊" onClick={onNew}><IconPlus /></button>
        </header>
      )}

      <div className="slist-body">
        {canFold && (
          <button className="fold-row" onClick={() => setFolded(!folded)}>
            <span>{pinned.length} 个置顶聊天</span>
            <span className={'fold-arrow' + (folded ? '' : ' open')}><IconChevron /></span>
          </button>
        )}
        {!(canFold && folded) && pinned.map((s) => (
          <Item key={s.id} s={s} mobile={mobile} active={s.id === current} onOpen={onOpen} onMenu={openMenu} onPin={onPin} />
        ))}
        {mode === 'project'
          ? <Grouped sessions={rest} employees={employees} current={current} mobile={mobile} onOpen={onOpen} onMenu={openMenu} onPin={onPin} />
          : rest.map((s) => <Item key={s.id} s={s} mobile={mobile} active={s.id === current} onOpen={onOpen} onMenu={openMenu} onPin={onPin} />)}
      </div>

      {menu && menuSession && (
        <div className="ctx-mask" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null) }}>
          <div className={'ctx' + (mobile ? ' sheet-like' : '')} style={mobile ? undefined : { left: menu.x, top: menu.y }}
            onClick={(e) => e.stopPropagation()}>
            {mobile && <div className="ctx-title">{empName(menuSession.employee)}</div>}
            <button onClick={() => { onPin(menu.id); setMenu(null) }}>{menuSession.pinned ? '取消置顶' : '置顶聊天'}</button>
            <button onClick={() => { onMute(menu.id); setMenu(null) }}>{menuMuted ? '取消免打扰' : '消息免打扰'}</button>
            {mobile && <button className="ctx-cancel" onClick={() => setMenu(null)}>取消</button>}
          </div>
        </div>
      )}
    </section>
  )
}

/** 右上角：换显示方式（点开一个小菜单，两种各一行说明） */
function ModeButton({ mode, open, setOpen, onMode, boxed }: { mode: ListMode; open: boolean; setOpen: (v: boolean) => void; onMode: (m: ListMode) => void; boxed?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent | TouchEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', close)
    document.addEventListener('touchstart', close)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('touchstart', close) }
  }, [open, setOpen])
  return (
    <span className="mode-wrap" ref={ref}>
      <button className={'icon-btn' + (boxed ? ' boxed' : '') + (mode !== 'recent' ? ' picked' : '')} aria-label="会话显示方式" title="会话显示方式" onClick={() => setOpen(!open)}>
        {mode === 'project' ? <IconGroupView /> : <IconListView />}
      </button>
      {open && (
        <div className="mode-menu" role="menu">
          {MODES.map((m) => (
            <button key={m.value} role="menuitemradio" aria-checked={mode === m.value} className={mode === m.value ? 'on' : ''} onClick={() => { onMode(m.value); setOpen(false) }}>
              <span className="mode-icon">{m.value === 'project' ? <IconGroupView /> : <IconListView />}</span>
              <span className="mode-text"><b>{m.label}</b><small>{m.desc}</small></span>
              {mode === m.value && <span className="mode-check"><IconCheck /></span>}
            </button>
          ))}
        </div>
      )}
    </span>
  )
}

/** 按项目分组：项目顺序和电脑上的项目栏一样（拖过的按拖的，其余按最近有消息的），没挂项目的放最后「其它」。
 *  段头点一下折叠 / 展开（记在这台设备上）；折起来时段头上照样有红点数字和「等你决定」，不会漏掉 */
function Grouped({ sessions, employees, current, mobile, onOpen, onMenu, onPin }: {
  sessions: Session[]; employees: Employee[]; current: string | null; mobile: boolean
  onOpen: (id: string) => void; onMenu: (id: string, x: number, y: number) => void; onPin: (id: string) => void
}) {
  const workspaces = useStore((st) => st.workspaces)
  const order = useStore((st) => st.settings.groupOrder) ?? [] // 分组自己的顺序：没设 = 按最近聊天（和项目栏拖出来的顺序分开）
  const [fold, setFold] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]') } catch { return [] } })
  const toggle = (id: string) => { const next = fold.includes(id) ? fold.filter((x) => x !== id) : [...fold, id]; setFold(next); localStorage.setItem(FOLD_KEY, JSON.stringify(next)) }
  const empOf = new Map(employees.map((e) => [e.id, e]))
  const { ranked, latest, noneLatest } = rankProjects(sessions, employees, workspaces, order)
  const [sorting, setSorting] = useState(false)
  const wsOf = (s: Session) => { const w = empOf.get(s.employee)?.workspace; return w && workspaces.some((x) => x.id === w) ? w : 'none' }
  const all = [...ranked.map((w) => ({ id: w.id, name: w.name, color: projColor(w.id, workspaces), at: latest.get(w.id) ?? 0 })), { id: 'none', name: '其它', color: 'var(--sub)', at: noneLatest }]
  // 按最近聊天：「其它」也一起按最近消息排（刚聊过的组都顶上来）；自己排的：「其它」固定最后
  if (!order.length) all.sort((a, b) => b.at - a.at)
  const groups = all.map((g) => ({ ...g, list: sessions.filter((s) => wsOf(s) === g.id) })).filter((g) => g.list.length)
  return (
    <>
      {groups.map((g) => {
        const shut = fold.includes(g.id)
        const red = g.list.reduce((n, s) => n + (badgeOf(s, empOf.get(s.employee)) === 'red' ? Math.max(1, s.unread ?? 0) : 0), 0)
        const wait = g.list.filter((s) => s.waiting).length
        const busy = g.list.filter((s) => s.working).length
        return (
          <div key={g.id} className="sgroup">
            <button type="button" className={'sgroup-head' + (shut ? ' shut' : '')} style={{ ['--pc' as string]: g.color }} aria-expanded={!shut} onClick={() => toggle(g.id)}>
              <i className="sgroup-bar" />
              <span className="sgroup-name" data-no-i18n={g.id !== 'none' ? '' : undefined}>{g.name}</span>
              <span className="sgroup-n">{g.list.length}</span>
              <span className="sgroup-sum">
                {shut && wait > 0 && <em className="pfx-warn">{`${wait} 件等你决定`}</em>}
                {shut && !wait && busy > 0 && <span className="sgroup-busy"><i className="pulse" />{`${busy} 个在干活`}</span>}
              </span>
              {shut && red > 0 && <i className="sgroup-badge">{red > 99 ? '99+' : red}</i>}
              <span className={'fold-arrow' + (shut ? '' : ' open')}><IconChevron /></span>
            </button>
            {!shut && g.list.map((s) => <Item key={s.id} s={s} mobile={mobile} active={s.id === current} onOpen={onOpen} onMenu={onMenu} onPin={onPin} noProj />)}
          </div>
        )
      })}
      {ranked.length > 1 && <button type="button" className="sgroup-sort" onClick={() => setSorting(true)}>{order.length ? '分组顺序：自己排的 · 调整' : '分组顺序：按最近聊天 · 调整'}</button>}
      {sorting && <SortSheet ids={ranked.map((w) => w.id)} custom={order.length > 0} latest={latest} onClose={() => setSorting(false)} />}
    </>
  )
}

/** 分组顺序：「按最近聊天」（默认：哪个项目最近有消息就顶到最上面）/「自己排」（上移 / 下移 / 移到最前，点了马上存）。
 *  存在设置 groupOrder 里（空 = 按最近），换台设备也一样；和电脑上项目栏拖出来的顺序（projOrder）分开。「其它」固定最后。
 *  两种都把现在的顺序列出来：按最近时每行写「几分钟前有消息」，看得出为什么这么排 */
function SortSheet({ ids, custom, latest, onClose }: { ids: string[]; custom: boolean; latest: Map<string, number>; onClose: () => void }) {
  const workspaces = useStore((st) => st.workspaces)
  const [manual, setManual] = useState(custom)
  const [list, setList] = useState(ids)
  const auto = [...ids].sort((x, y) => (latest.get(y) ?? 0) - (latest.get(x) ?? 0))
  const save = (next: string[]) => { setList(next); setSettings({ groupOrder: next }) }
  const move = (i: number, to: number) => { if (to < 0 || to >= list.length) return; const l = list.slice(); const [x] = l.splice(i, 1); l.splice(to, 0, x); save(l) }
  const pick = (m: boolean) => {
    if (m === manual) return
    setManual(m)
    if (!m) { setSettings({ groupOrder: [] }); toast('已改成按最近聊天排') } else save(auto)
  }
  const shown = manual ? list : auto
  const ago = (t?: number) => { if (!t) return '还没有消息'; const m = Math.round((Date.now() - t) / 60_000); return m < 1 ? '刚刚有消息' : m < 60 ? `${m} 分钟前有消息` : m < 1440 ? `${Math.round(m / 60)} 小时前有消息` : `${Math.round(m / 1440)} 天前有消息` }
  const mode = (m: boolean, icon: ReactNode, title: string, desc: string) => (
    <button type="button" role="radio" aria-checked={manual === m} className={'smode' + (manual === m ? ' on' : '')} onClick={() => pick(m)}>
      <span className="smode-ic">{icon}</span>
      <span className="smode-txt"><b>{title}</b><small>{desc}</small></span>
      <span className="smode-radio" />
    </button>
  )
  return (
    <Sheet title="分组顺序" onClose={onClose}>
      <div className="sort-list">
        <div className="sort-modes" role="radiogroup">
          {mode(false, <IconRecent />, '按最近聊天', '有新消息就自动顶上来')}
          {mode(true, <IconHandSort />, '自己排', '顺序固定，不会自己变')}
        </div>
        <div className="sort-cap">{manual ? '点箭头调整，马上生效' : '现在的顺序'}</div>
        <div className={'sort-items' + (manual ? '' : ' ro')}>
          {shown.map((id, i) => {
            const w = workspaces.find((x) => x.id === id)
            if (!w) return null
            return (
              <div key={id} className="sort-item" style={{ ['--pc' as string]: projColor(id, workspaces) }}>
                <span className="sort-no">{i + 1}</span>
                <span className="sort-main"><b data-no-i18n="">{w.name}</b>{!manual && <small>{ago(latest.get(id))}</small>}</span>
                {manual && (
                  <span className="sort-btns">
                    <button type="button" aria-label="移到最前" title="移到最前" disabled={i === 0} onClick={() => move(i, 0)}><IconToTop /></button>
                    <button type="button" aria-label="上移" title="上移" disabled={i === 0} onClick={() => move(i, i - 1)}><span className="flip"><IconChevron /></span></button>
                    <button type="button" aria-label="下移" title="下移" disabled={i === list.length - 1} onClick={() => move(i, i + 1)}><IconChevron /></button>
                  </span>
                )}
              </div>
            )
          })}
          {manual && <div className="sort-item fixed"><span className="sort-no">·</span><span className="sort-main"><b>其它</b><small>没挂项目的员工，固定在最后</small></span></div>}
        </div>
        <p className="hint">换台设备也是这个顺序。</p>
        <div className="row-actions"><button type="button" className="btn primary" onClick={onClose}>好了</button></div>
      </div>
    </Sheet>
  )
}

function Item({ s, mobile, active, onOpen, onMenu, onPin, noProj }: {
  s: Session; mobile: boolean; active: boolean; onOpen: (id: string) => void; onMenu: (id: string, x: number, y: number) => void; onPin: (id: string) => void
  /** 按项目分组时段头已经写了项目，这一行就不再写 */
  noProj?: boolean
}) {
  const e = useStore((st) => st.employees.find((x) => x.id === s.employee))
  const workspaces = useStore((st) => st.workspaces)
  const press = useRef<number | null>(null)
  const long = useRef(false)

  // 长按 0.5 秒 = 打开菜单（手机）；右键同理（电脑）
  // 手机左滑 = 打开「置顶 / 免打扰」（和微信一样）
  const sx = useRef<number | null>(null)
  const start = (x: number, y: number) => {
    sx.current = x
    long.current = false
    press.current = window.setTimeout(() => { long.current = true; onMenu(s.id, x, y) }, 500)
  }
  const cancel = () => { if (press.current) { clearTimeout(press.current); press.current = null } }

  if (!e) return null
  const badge = badgeOf(s, e)
  // 右边的项目标签：项目名 + 项目颜色
  const w = workspaces.find((x) => x.id === e.workspace)
  const proj = w && !noProj ? { name: w.name, color: projColor(w.id, workspaces) } : undefined
  return (
    <div role="button" tabIndex={0}
      className={'sitem' + (s.pinned ? ' pinned' : '') + (active ? ' active' : '')}
      onClick={() => { if (!long.current) onOpen(s.id) }}
      onKeyDown={(ev) => ev.key === 'Enter' && onOpen(s.id)}
      onContextMenu={(ev) => { ev.preventDefault(); cancel(); onMenu(s.id, ev.clientX, ev.clientY) }}
      onTouchStart={(ev) => start(ev.touches[0].clientX, ev.touches[0].clientY)}
      onTouchEnd={cancel}
      onTouchMove={(ev) => { cancel(); const x = ev.touches[0].clientX; if (sx.current !== null && sx.current - x > 60) { sx.current = null; long.current = true; onMenu(s.id, x, ev.touches[0].clientY) } }}
    >
      <span className="sitem-av">
        <Avatar id={e.id} size={mobile ? 48 : 44} />
        {badge === 'red' && <i className="badge" title={s.waiting ? '有事等你决定：点开聊天，最上面那条提示里「去看」或「以后再说」，红点就消' : '新消息：点开看了就消'}>{Math.max(1, s.unread ?? 0) > 99 ? '99+' : Math.max(1, s.unread ?? 0)}</i>}
        {badge === 'grey' && !s.working && <i className="grey-dot" />}
        {s.working && <i className="s-dot run" />}
      </span>
      <span className="sitem-main">
        {/* 上面一行：左边名字 + 职位（最多 6 个汉字 / 12 个英文），右边时间；第二行：项目（项目颜色的字）+ 最后一句 */}
        <span className="sitem-top">
          <span className="sitem-name"><b data-no-i18n="">{e.name}</b>{e.role && <span className="role-tag" data-no-i18n="" title={e.role}>{e.role}</span>}</span>
          <span className="sitem-right">
            <time>{s.time}</time>
          </span>
        </span>
        <span className="sitem-bottom">
          <span className={'sitem-last' + (s.working ? ' run' : '')}>
            {/* 要你决定的放最前面，员工在干活（比如正等你确认）也不能被盖住 */}
            {/* 项目：第二行开头、和名字对齐，只是带项目颜色的字（不要框），后面接最后一句 */}
            {proj && <span className="sitem-proj" data-no-i18n="" title={`项目：${proj.name}`} style={{ ['--pc' as string]: proj.color }}>{proj.name}</span>}
            {s.waiting && <em className="pfx-warn">[{s.waiting}]</em>}
            {s.working ? <><i className="pulse" />{s.working}</> : s.last}
          </span>
          {e.notify === 'none' && <span className="muted-icon"><IconBellOff /></span>}
        </span>
      </span>
      {!mobile && (
        <button type="button" className={'sitem-pin' + (s.pinned ? ' on' : '')} title={s.pinned ? '取消置顶' : '置顶'} onClick={(ev) => { ev.stopPropagation(); onPin(s.id) }}>
          <svg viewBox="0 0 24 24" width="15" height="15" fill={s.pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 17v5M9 3h6l-1 6 4 3v2H6v-2l4-3z" /></svg>
        </button>
      )}
    </div>
  )
}
