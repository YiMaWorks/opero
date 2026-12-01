// 每个项目一种颜色（会话列表的项目标签用，帮着一眼分清名字相近的项目，少发错）。
// 按项目创建先后（id 是按时间生成的）从一组色相差得开的颜色里依次挑：10 个以内不重复，名字再像颜色也不一样。
import type { Workspace } from './types'

const PALETTE = ['#4F46E5', '#0EA5E9', '#16A34A', '#EA580C', '#DB2777', '#9333EA', '#0D9488', '#CA8A04', '#DC2626', '#2563EB']

export function projColor(id: string, all: Pick<Workspace, 'id'>[]): string {
  const ids = all.map((w) => w.id).sort()
  const i = ids.indexOf(id)
  return PALETTE[(i < 0 ? 0 : i) % PALETTE.length]
}
