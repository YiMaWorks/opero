// {{secret:凭证名}} → 值（只认「员工能用」的凭证）；拿到的值要从输出里抹掉（scrub）
import { all } from './db.ts'
import { getSecret } from './vault.ts'
import type { Credential, Employee } from './types.ts'

/** emp：员工用的时候只认它档案里勾了的凭证；不给 = 主人自己配的（比如发布的部署命令） */
export function fillSecrets(text: string, emp?: Employee): { text: string; secrets: string[] } | { error: string } {
  const secrets: string[] = []
  let err = ''
  const out = text.replace(/\{\{secret:([^}]+)\}\}/g, (_, raw: string) => {
    // 一个凭证存了好几样（微信小程序的 AppSecret 和上传密钥）：{{secret:名字.哪一样}}
    let name = raw.trim()
    let part = ''
    const list = all<Credential>('credentials')
    let c = list.find((x) => x.name === name || x.id === name)
    if (!c && name.includes('.')) { const i = name.lastIndexOf('.'); const base = list.find((x) => x.name === name.slice(0, i) || x.id === name.slice(0, i)); if (base?.meta?.parts) { c = base; part = name.slice(i + 1); name = name.slice(0, i) } }
    if (!c) { err = `没有叫「${name}」的凭证（list_credentials 看有哪些）`; return '' }
    if (!c.aiAllowed) { err = `凭证「${c.name}」设成了只有主人本人能用`; return '' }
    if (emp && !emp.creds?.includes(c.id)) { err = `凭证「${c.name}」没给你开：请主人在员工「${emp.name}」的档案 →「能用的凭证」里勾上它`; return '' }
    let v = getSecret(c.id)
    if (!v) { err = `凭证「${c.name}」没有存值`; return '' }
    const parts = c.meta?.parts ? c.meta.parts.split(',') : []
    if (parts.length) {
      if (!part) { err = `凭证「${c.name}」存了好几样，要写清楚用哪一样：${parts.map((p) => `{{secret:${c!.name}.${p}}}`).join('、')}`; return '' }
      let obj: Record<string, string> = {}
      try { obj = JSON.parse(v) } catch { /* 存坏了 */ }
      if (!obj[part]) { err = `凭证「${c.name}」里没有「${part}」（有：${parts.join('、')}）`; return '' }
      v = obj[part]
    }
    secrets.push(v)
    return v
  })
  return err ? { error: err } : { text: out, secrets }
}
