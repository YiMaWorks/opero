// 第一次设主人要一次性口令（刚装好、还没打开网页时，谁先访问谁就成了主人——堵上）。
// 还没有主人时生成，存在数据目录（0600，只有 Opero 自己读得到），启动日志、安装脚本结尾、`opero setup-link` 都会给出带口令的链接；
// 设好主人就删。在服务器本机直接访问（没经代理）不用口令（开发、本机试用）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { cfg } from './config.ts'

const file = () => path.join(cfg.data, 'setup-token')

/** 现在的口令；没有就生成一个 */
export function setupToken(): string {
  try { const t = fs.readFileSync(file(), 'utf8').trim(); if (t) return t } catch { /* 没有 */ }
  const t = crypto.randomBytes(18).toString('base64url')
  fs.mkdirSync(cfg.data, { recursive: true })
  fs.writeFileSync(file(), t, { mode: 0o600 })
  return t
}
export function checkSetupToken(given: unknown): boolean {
  const want = Buffer.from(setupToken())
  const got = Buffer.from(String(given ?? '').trim())
  return got.length === want.length && crypto.timingSafeEqual(got, want)
}
export function clearSetupToken() { fs.rmSync(file(), { force: true }) }
/** 带口令的设置链接（配了外网地址用它，没配用监听的地址） */
export function setupLink(): string {
  const base = cfg.publicUrl || `http://${cfg.host === '0.0.0.0' || cfg.host === '::' ? '<服务器IP>' : cfg.host}:${cfg.port}`
  return `${base}/?setup=${setupToken()}`
}
