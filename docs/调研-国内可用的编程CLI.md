# 调研：中国大陆能用的命令行编程 Agent（2026-12-03）

目的：Opero 的员工跑在命令行 Agent 上，看国内服务器（不翻墙）能用哪些，下一步接哪几个。版本号是 2026-12-03 npm / PyPI / GitHub 上查到的；「未核实」= 没找到可靠来源。

Opero 现在接了：**Claude Code**（每个账号能填 `ANTHROPIC_BASE_URL`，接国产端点就能国内直连）、**Codex CLI**、**Qwen Code**、**CodeBuddy Code**。

接入 Opero 要看的几点：能不能无头跑（`-p` 这类）、输出是不是流式 JSON、能不能接 MCP（Opero 的工具）、权限审批能不能交给 Opero（Claude Code 的 `--permission-prompt-tool`、hooks 或 ACP 的权限请求）、能不能接着上次的会话。

今年的变化：**iFlow CLI 2026-04-17 停服**（官方让迁到 Qoder CLI）；**旧的 Python 版 kimi-cli 归档**，换成 Kimi Code CLI；**Qwen Code 免费 OAuth 2026-04-15 停了**，改用百炼 Key / Coding Plan。智谱、DeepSeek、讯飞目前**没有官方的编程 CLI**。

## 一、国内厂商自己的 CLI

| CLI / 厂商 | 安装 | 版本 | 许可 | 模型 / 认证 | 国内直连 | 无头 / 输出 | MCP | 审批 | 续接 | 来源 |
|---|---|---|---|---|---|---|---|---|---|---|
| Qwen Code（阿里，**已接**） | `npm i -g @qwen-code/qwen-code` | 0.29.3 | Apache-2.0（未核实） | 百炼 Key / Coding Plan / Qwen 订阅 | 是 | `-p`，stream-json | 有 | 已接 | 有 | github.com/QwenLM/qwen-code |
| CodeBuddy Code（腾讯，**已接**） | `npm i -g @tencent-ai/codebuddy-code` | 2.188.1 | 闭源 | 腾讯账号 / Key | 是 | 和 Claude Code 一样的 `-p --output-format/--input-format stream-json` | 有 | `--permission-mode`、`--permission-prompt-tool`、hooks | 有 | codebuddy.ai/docs/cli/headless |
| **Kimi Code CLI**（月之暗面） | `npm i -g @moonshot-ai/kimi-code` 或官方脚本 | 2.8.1（11-26） | MIT | Kimi 会员登录或开放平台 Key | 是 | `kimi -p … --output-format stream-json`（JSONL） | 有 | `-p` 下固定自动；PreToolUse hook 能拒（退出码 2，最多等 600 秒）；`kimi acp` | `-c` / `-S <id>` | github.com/MoonshotAI/kimi-code |
| **Qoder CLI**（阿里 Qoder，iFlow 的接班） | `npm i -g @qoder-ai/qodercli`（国内版命令 `qodercn`） | 1.1.104（12-02） | 闭源 | 登录或 `QODER_PERSONAL_ACCESS_TOKEN` | 国内版是 | `-p -o text/json/stream-json` | 有 | `--yolo`、`--allowed-tools`、hooks；有没有 prompt tool 未核实 | `-c` / `-r <id>` | docs.qoder.cn/cli |
| **MiniMax Code**（`mcode`） | `npm i -g @minimax-ai/code` 或官方脚本 | 0.8.2（12-03） | MIT | `mcode login`（Token Plan）或自带 Key | 是 | `mcode exec --output-format json/stream-json`（像 Codex 的 `exec --json`） | 有 | `--permission smart/full/off`；`mcode acp` | `--continue` / `--session` | github.com/MiniMax-AI/minimax-code |
| Comate CLI（百度文心快码，预览） | `npm i -g @comate/comatecli` | 2.0.0（9-16） | MIT（以 license 为准） | 设备码登录 / license | 是 | `comatecli run -q`，自有事件格式 | 有 | 没有自动模式，Bash 要交互确认 | 有 | cloud.baidu.com/doc/COMATE |
| 码道 CLI（华为云 CodeArts） | 官方脚本 | 未核实 | 闭源，个人免费 | 华为云 AK，MaaS 模型 | 是 | `codearts run --format json` | 有 | 规则文件 allow / ask / deny | 有 | support.huaweicloud.com（疑似 OpenCode 分支） |
| Step Code（阶跃星辰） | 官方脚本 | 未核实（9 月发布） | MIT | Step Plan / Key | 是 | 未核实 | 有 | 四档权限 | 未核实 | github.com/stepfun-ai/Step-Code |
| Trae Agent（字节） | 源码装（uv） | alpha，没发版 | MIT | 自带 Key | 是 | `trae-cli run` | 弱 | 基本没有 | 没有 | github.com/bytedance/trae-agent |
| iFlow CLI（阿里心流） | — | 0.5.19 | MIT | **已停服** | — | — | — | — | — | github.com/iflow-ai/iflow-cli |

## 二、国外 / 开源 CLI + 国产模型

| CLI | 版本 | 许可 | 国内直连 | 无头 | 审批 |
|---|---|---|---|---|---|
| Claude Code + 国产 Anthropic 兼容端点（**已接**） | 2.1.335 | 闭源 | 模型走国产端点就行；建议 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`（Opero 已设） | 已接 | 已接 |
| Codex CLI（**已接**） | 0.173.0 | Apache-2.0 | 配国产 OpenAI 兼容端点可用（没逐家试） | 已接 | 已接 |
| **OpenCode** | npm 1.19.6 / GitHub v2.4.4 | MIT | 是，接任意 OpenAI / Anthropic 兼容端点 | `opencode run --format json`；`opencode serve` HTTP API（JSON 事件没文档） | `permission` 规则 |
| Cline CLI | 3.0.76 | Apache-2.0 | 自带 Key | `--json`（NDJSON）、`--acp` | `--yolo` / `--auto-approve` |
| Crush | 0.104.0 | FSL-1.1-MIT | 自带 Key | 未核实 | yolo |
| Goose | 1.61.1 | Apache-2.0 | 自带 Key | `goose run` | 有 |
| Aider | 0.86.2（2 月起基本停更） | Apache-2.0 | 可用 | `--message`，没有 MCP | `--yes-always` |
| Gemini CLI | 0.72.0 | Apache-2.0 | **不能**（被墙 + 地区限制） | — | — |

## 三、Claude Code 能接的国产端点（填在 Claude 账号的「接口地址」里）

| 厂商 | `ANTHROPIC_BASE_URL` | 价格（第三方汇总，未核实的标了） |
|---|---|---|
| 智谱 GLM Coding Plan | `https://open.bigmodel.cn/api/anthropic` | 约 ¥118 / 538 / 1078 每月（未核实）；官方写了用 Claude Code 2.1.140 验证过、1M 上下文 |
| Kimi Code 会员 | `https://api.kimi.com/coding/` | 含在 Kimi 会员里（¥49 / 99 / 199 / 699，未核实） |
| 阿里百炼 Coding Plan | `https://coding.dashscope.aliyuncs.com/apps/anthropic` | Pro ¥200 / 月，每天限量；**要 `sk-sp-` 开头的专属 Key**，普通 Key 会按量扣钱；一个套餐能切 Qwen / GLM / Kimi / MiniMax / DeepSeek |
| 火山方舟 Coding Plan | `https://ark.cn-beijing.volces.com/api/coding` | Lite ¥40 / Pro ¥200 每月；也能切多家模型 |
| DeepSeek | `https://api.deepseek.com/anthropic` | 按量，没有包月 |
| MiniMax Token Plan | `https://api.minimaxi.com/anthropic` | ¥49 / 月起（改过几次价，未核实） |

稳的程度：智谱、Kimi（模型厂商自己写接入文档、一直在更新）> 百炼、方舟（大云厂商、能开票，适合公司）> DeepSeek（按量最便宜）> MiniMax。

## 四、建议

**下一步接（按划算排）：**
1. **Kimi Code CLI**：用的人多、MIT、有会员套餐；`-p --output-format stream-json` 和 Claude Code 很像。审批用 PreToolUse hook 阻塞等 Opero 回复，或者走 ACP。工作量中等。
2. **Qoder CLI**：iFlow 停服后阿里官方的接班，参数几乎照搬 Claude Code（`-p`、`-o stream-json`、hooks、`-c` / `-r`），接起来最省事；缺点闭源，审批能不能走 prompt tool 要实测。
3. **OpenCode**：开源、什么国产 API 都能接，补上「只有一个 API Key」的用户；华为码道疑似它的分支，一份适配可能两家都能用。JSON 事件没文档，要锁版本。
4. （可选）**MiniMax Code**：`exec --json` 和 Codex 像，MIT，带 ACP。

另一条路：Kimi、MiniMax、Cline 都支持 **ACP**（Agent Client Protocol）。做一个通用的 ACP 适配器，权限审批统一走 ACP 的权限请求，可能比一家一家写解析划算。

**先不接：** Comate（自有格式、没有无头审批）、Step Code（无头没核实）、Trae Agent（alpha）、Gemini CLI（国内不通）、Aider（停更）。

**不用写代码就能做的：** Claude Code 接国产端点 Opero 已经支持（Claude 账号填接口地址 + Key）。可以在「AI 执行器 → Claude Code → 加账号」里把上面几家做成一键预设（选厂商就填好地址、提示 Key 去哪拿、模型怎么映射），用户不用自己查。
