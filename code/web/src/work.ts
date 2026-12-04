// 每个员工都是一个 work：模型 · 思考方式 · 审核方式 的选项和文字
import type { Approval, Effort } from './types'

/** 各执行器能选的模型。没列出的执行器只给「执行器默认」（用它自己配置里的模型）。 */
const MODELS: Record<string, string[]> = {
  'Claude Code': ['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.1'],
  'Qwen Code': ['qwen3-coder-plus', 'qwen3-coder-flash', 'qwen3-max', '执行器默认'],
  'Kimi Code': ['kimi-for-coding', '执行器默认'],
}
/** Opero 能驱动的 AI 执行器：名字、谁家的、一句话、官网、图标（public/exec/，各家官方的图标） */
export const EXECUTORS = [
  { value: 'Claude Code', kind: 'claude', vendor: 'Anthropic', desc: '最稳，推荐', site: 'https://claude.com/product/claude-code', logo: 'claude.svg' },
  { value: 'Codex', kind: 'codex', vendor: 'OpenAI', desc: 'OpenAI API Key', site: 'https://openai.com/codex/', logo: 'codex.svg' },
  { value: 'Qwen Code', kind: 'qwen', vendor: '阿里 · 通义', desc: '百炼 API Key，国内直连', site: 'https://qwenlm.github.io/qwen-code-docs/', logo: 'qwen.png' },
  { value: 'CodeBuddy Code', kind: 'codebuddy', vendor: '腾讯', desc: 'CodeBuddy API Key，国内直连', site: 'https://www.codebuddy.cn/cli/', logo: 'codebuddy.svg' },
  { value: 'Kimi Code', kind: 'kimi', vendor: '月之暗面', desc: 'Kimi 会员 Key，国内直连', site: 'https://www.kimi.com/code', logo: 'kimi.png' },
  { value: 'Qoder CLI', kind: 'qoder', vendor: '阿里 · Qoder', desc: 'Qoder 访问令牌，国内直连', site: 'https://qoder.cn', logo: 'qoder.png' },
  { value: 'MiniMax Code', kind: 'minimax', vendor: 'MiniMax', desc: 'MiniMax API Key，国内直连', site: 'https://code.minimax.cn', logo: 'minimax.png' },
] as const
export type ExecName = (typeof EXECUTORS)[number]['value']
export type ExecKind = (typeof EXECUTORS)[number]['kind']
/** 执行器名字（可能是老写法）→ 哪一种 */
export const execKind = (executor?: string): ExecKind => {
  const s = String(executor ?? '')
  return /codex/i.test(s) ? 'codex' : /qwen/i.test(s) ? 'qwen' : /codebuddy/i.test(s) ? 'codebuddy' : /kimi/i.test(s) ? 'kimi' : /qoder/i.test(s) ? 'qoder' : /minimax|mcode/i.test(s) ? 'minimax' : 'claude'
}
export const execName = (executor?: string): ExecName => EXECUTORS.find((x) => x.kind === execKind(executor))!.value
/** 真的一套：后台从 Anthropic / OpenAI 读到的完整列表（GET /api/ai/models），读到了就用它 */
let liveModels: { claude: string[]; codex: string[] } | null = null
export const setLiveModels = (m: { claude: string[]; codex: string[] }) => { liveModels = m }
export const modelsFor = (executor: string) => {
  const k = execKind(executor)
  return (liveModels && (k === 'claude' || k === 'codex') ? liveModels[k] : null) ?? MODELS[execName(executor)] ?? ['执行器默认']
}

export const EFFORTS: { value: Effort; label: string; desc: string }[] = [
  { value: 'low', label: '低', desc: '最快，简单问答' },
  { value: 'medium', label: '中', desc: '日常' },
  { value: 'high', label: '高', desc: '排查、改代码' },
  { value: 'xhigh', label: '超高', desc: '难题、大改动' },
  { value: 'max', label: '最大', desc: '最慢最贵，少用' },
]

export const APPROVALS: { value: Approval; label: string; short: string; desc: string }[] = [
  { value: 'auto', label: '自动', short: '自动', desc: '信任 AI：有权限就直接做（推荐）；危险操作照样要你本人' },
  { value: 'edits', label: '改文件自动，跑命令要问', short: '命令要问', desc: '改代码不问；执行命令前出卡片让你点' },
  { value: 'ask', label: '每一步都问', short: '每步都问', desc: '改文件、跑命令都先问你' },
  { value: 'plan', label: '只看不改', short: '只看不改', desc: '计划模式：只读、只分析，给方案不动手' },
]

export const effortLabel = (e: Effort) => EFFORTS.find((x) => x.value === e)?.label ?? e
export const approvalShort = (a: Approval) => APPROVALS.find((x) => x.value === a)?.short ?? a
export const approvalLabel = (a: Approval) => APPROVALS.find((x) => x.value === a)?.label ?? a
