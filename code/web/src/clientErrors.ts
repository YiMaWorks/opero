// 网页自己出的错报给后台，进问题清单（同一个错合并计数）——复现不了的白屏 / 渲染报错，下次出现时能拿到真的报错栈。
// 报三种：ErrorBoundary 接住的渲染错（带组件栈）、没接住的 error、没处理的 Promise 拒绝；另外看「白屏」：登录后 #root 空了。
// 只在真的一套上报；同一个错 10 分钟内只报一次；网络断开、浏览器自己的噪音不报。
import { LIVE } from './mode'
import { getState } from './store'

declare const __APP_VERSION__: string

const sent = new Map<string, number>()
const recent: string[] = []
const NOISE = /ResizeObserver loop|Failed to fetch|NetworkError|Load failed|AbortError|The operation was aborted|signal is aborted|Importing a module script failed|dynamically imported module/i

export function reportError(kind: 'render' | 'error' | 'rejection' | 'blank', e: unknown, extra: { componentStack?: string } = {}) {
  if (!LIVE) return
  const err = e instanceof Error ? e : new Error(typeof e === 'string' ? e : String((e as { message?: string })?.message ?? e))
  const message = (err.message || String(e)).slice(0, 300)
  if (!message || NOISE.test(message)) return
  if (kind !== 'blank') { recent.push(`${kind}: ${message}`); if (recent.length > 5) recent.shift() }
  const k = `${kind}:${message}`
  if (Date.now() - (sent.get(k) ?? 0) < 10 * 60_000) return
  sent.set(k, Date.now())
  void fetch('api/client-errors', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Opero': '1' },
    body: JSON.stringify({
      kind, message, stack: String(err.stack ?? '').slice(0, 4000), componentStack: extra.componentStack?.slice(0, 3000),
      recent: kind === 'blank' ? recent.slice() : undefined,
      url: location.pathname + location.hash, ua: navigator.userAgent, web: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '',
    }),
  }).catch(() => { /* 报不上就算了 */ })
}

/** 开始看：没接住的错、没处理的拒绝、白屏（登录后 #root 连着两次是空的） */
export function watchErrors() {
  if (!LIVE) return
  window.addEventListener('error', (e) => reportError('error', e.error ?? e.message))
  window.addEventListener('unhandledrejection', (e) => reportError('rejection', e.reason))
  let empty = 0
  setInterval(() => {
    const a = getState().auth
    if (a.booting || !a.loggedIn) { empty = 0; return }
    const root = document.getElementById('root')
    empty = root && root.childElementCount === 0 ? empty + 1 : 0
    if (empty === 2) reportError('blank', new Error('页面空白（#root 里什么都没有）'))
  }, 3000)
}
