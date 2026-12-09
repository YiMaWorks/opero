// 项目分组（只是项目上的一个名字，后台 code/server/src/wsgroups.ts）：
//   GroupChip：项目页标题下就地改（点一下弹菜单：已有分组 / 新分组 / 不分组）；
//   GroupMenu：「项目」页卡片右键同一个菜单。也可以跟员工说「把 a、b 放进 X」（project_group 工具）。
//   会话页左边的项目栏故意不分组：多一层就多点一下。
import { useState } from 'react'
import { FolderClosed } from 'lucide-react'
import type { Workspace } from '../types'
import { useStore } from '../store'
import { call } from '../live'

export const groupsOf = (wss: Workspace[]) => [...new Set(wss.map((w) => w.group).filter((g): g is string => !!g))].sort((a, b) => a.localeCompare(b, 'zh-CN'))

export const setGroup = (w: Workspace, group: string) =>
  call('PUT', `/api/workspaces/${w.id}`, { group }, group ? `已放进「${group}」` : '已移出分组')

export function GroupMenu({ w, at, onClose }: { w: Workspace; at: { x: number; y: number }; onClose: () => void }) {
  const wss = useStore((s) => s.workspaces)
  const [name, setName] = useState('')
  const pick = (g: string) => { onClose(); if (g !== (w.group ?? '')) void setGroup(w, g) }
  const groups = groupsOf(wss)
  const left = Math.max(8, Math.min(at.x, window.innerWidth - 228))
  const top = Math.max(8, Math.min(at.y, window.innerHeight - 80 - (groups.length + 2) * 38))
  return (
    <>
      <div className="ctx-mask" onClick={(e) => { e.stopPropagation(); onClose() }} onContextMenu={(e) => { e.preventDefault(); onClose() }} />
      <div className="ctx grp-menu" style={{ left, top, zIndex: 36 }} onClick={(e) => e.stopPropagation()}>
        <div className="grp-menu-title">{`「${w.name}」放进哪个分组`}</div>
        {groups.map((g) => <button key={g} className={g === w.group ? 'on' : ''} onClick={() => pick(g)}><span data-no-i18n="">{g}</span>{g === w.group && <small>现在</small>}</button>)}
        <form className="grp-menu-new" onSubmit={(e) => { e.preventDefault(); const g = name.trim(); if (g) pick(g) }}>
          <input value={name} maxLength={20} autoFocus={!groups.length} onChange={(e) => setName(e.target.value)} placeholder={groups.length ? '或者新分组，回车' : '新分组名，回车'} />
        </form>
        {w.group && <button onClick={() => pick('')}>不分组</button>}
      </div>
    </>
  )
}

/** 项目页标题下的分组：没分组显示「加分组」，点一下就地选 */
export function GroupChip({ w }: { w: Workspace }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  return (
    <>
      <button type="button" className={'grp-chip' + (w.group ? '' : ' empty')} title="项目多了按分组放，「项目」页按分组列"
        onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setAt({ x: r.left, y: r.bottom + 4 }) }}>
        <FolderClosed size={13} /><span data-no-i18n={w.group ? '' : undefined}>{w.group || '加分组'}</span>
      </button>
      {at && <GroupMenu w={w} at={at} onClose={() => setAt(null)} />}
    </>
  )
}
