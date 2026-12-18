// 少确认（员工资料「少确认」开关）：开了以后开发 / 测试直接做（审核方式跟着变成「自动」），
// 生产要确认的卡片多一个「同意，2 小时内同类不再问」：点了以后同一个员工、同一类事（同一台服务器上改东西、
// 同一个库改数据、同一个发布目标发布）在时间内直接放行。明显危险的（删库、强推、删浅目录…）和放宽安全的照样每次问。
import { emit } from './bus.ts'
import { get, put } from './db.ts'
import type { Employee } from './types.ts'

export const TRUST_MS = 2 * 3600_000
export const TRUST_TEXT = '2 小时'
/** 「同类」：key 决定放行范围，label 给人看（卡片上、员工资料里） */
export type Scope = { key: string; label: string }
export type Grant = Scope & { until: number }

const save = (e: Employee) => { put('employees', e); emit({ t: 'put', coll: 'employees', item: e }) }

/** 还没过期的放行 */
export const grantsOf = (e: Employee, now = Date.now()): Grant[] => (e.trust ?? []).filter((g) => g.until > now)

/** 这件事现在直接放行吗：开着少确认、而且主人在时间内放过同类 */
export const trusted = (e: Employee, key: string) => !!e.lessAsk && grantsOf(e).some((g) => g.key === key)

/** 主人点了「同意，2 小时内同类不再问」 */
export function grant(empId: string, s: Scope): Grant | undefined {
  const e = get<Employee>('employees', empId)
  if (!e || !e.lessAsk) return undefined
  const g: Grant = { key: s.key, label: s.label, until: Date.now() + TRUST_MS }
  save({ ...e, trust: [...grantsOf(e).filter((x) => x.key !== s.key), g] })
  return g
}

/** 收回：给 key 收回一条，不给全收回 */
export function revoke(empId: string, key?: string): Employee | undefined {
  const e = get<Employee>('employees', empId)
  if (!e) return undefined
  const next = { ...e, trust: key ? grantsOf(e).filter((g) => g.key !== key) : [] }
  save(next)
  return next
}

/** 开 / 关少确认：开 = 审核方式变「自动」；关 = 放过的全部收回（审核方式不动） */
export function setLess(e: Employee, on: boolean): Employee {
  return on ? { ...e, lessAsk: true, approval: 'auto', trust: grantsOf(e) } : { ...e, lessAsk: false, trust: [] }
}

/** 剩多久（给人看） */
export function leftText(until: number, now = Date.now()): string {
  const m = Math.max(1, Math.round((until - now) / 60_000))
  return m >= 60 ? `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ''}` : `${m} 分`
}
