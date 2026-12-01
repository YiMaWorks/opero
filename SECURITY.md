# Security Policy

[中文](#安全说明)

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Report privately through GitHub: open the repository's **Security** tab → **Report a vulnerability** (GitHub private vulnerability reporting). Only the maintainers can see it.

Please include:

- what an attacker can do (the impact), and what they need first (network access to Opero, a logged-in owner, an AI employee, an installed Agent…);
- the Opero version (`opero info`, or **Me → About** in the web app) and how it is deployed (install script, Docker, behind nginx…);
- steps to reproduce, or a proof of concept.

We aim to acknowledge within 7 days, and to ship a fix as fast as the severity requires. Fixes are released as a normal version; the change log marks them as **security updates**. Once a fix is out we are happy to credit you in the change log (tell us if you prefer not to be named).

## Supported versions

Opero is released continuously. Security fixes go into the latest version only, so please keep your installation up to date (`sudo opero update`; Agents on other servers upgrade themselves).

## What counts — and what is by design

Opero lets AI employees do real work on your servers, so some powers are intentional:

- **Employees run commands on servers you connect**, including the server Opero itself runs on. A command on the Opero host can read what that account can read. Read-only commands run directly; commands that change things follow the employee's review mode, and dangerous ones always need you to confirm. If that is too much for you, connect only the servers you want employees on, give employees the "read only" review mode, or run Opero on its own host.
- **Credentials are used, not shown**: employees reference secrets as `{{secret:name}}` and Opero fills them in; output is masked. Masking is best effort — an employee with a credential can still use it.

Things we do want to hear about include (not a complete list): getting into Opero without the owner's login or a paired device; claiming a fresh install; an employee reading the vault, the database or another employee's session **without** going through commands you allowed; a git / build / file-sharing path that runs employee code as the Opero account or leaks tokens; bypassing the read-only checks, confirmations or rate limits; making an Agent run tasks that were not signed by your Opero.

---

# 安全说明

[English](#security-policy)

## 发现漏洞怎么报

**安全问题请不要公开提 issue。**

请在 GitHub 上私下报告：打开仓库的 **Security** 标签页 → **Report a vulnerability**（GitHub 的私下报告漏洞），只有维护者看得到。

请写清楚：

- 能做到什么（影响），事先要有什么条件（能访问到 Opero、已经登录的主人、一个 AI 员工、装好的 Agent……）；
- Opero 的版本（`opero info`，或者网页「我 → 关于」）和部署方式（安装脚本、Docker、nginx 反代……）；
- 复现步骤或者验证代码。

我们争取 7 天内回复，按严重程度尽快修。修复跟着正常版本发，变更记录里标「安全更新」。修好发出后，愿意的话会在变更记录里写上你的名字（不想署名请告诉我们）。

## 支持的版本

Opero 持续发布，安全修复只进最新版本，请保持更新（`sudo opero update`；别的服务器上的 Agent 会自己升级）。

## 哪些算漏洞，哪些是设计如此

Opero 让 AI 员工在你的服务器上真的干活，所以有些能力是故意给的：

- **员工能在你接入的服务器上跑命令**，包括 Opero 自己所在的那台。在 Opero 那台上跑的命令，能读到那个账号能读的东西。只读命令直接跑；会改东西的按员工的审核方式来，危险的一律要你本人确认。觉得太宽，可以只接入想让员工用的服务器、把员工设成「只看不改」，或者把 Opero 单独装一台。
- **凭证只用不看**：员工用 `{{secret:名字}}` 引用，Opero 替它填，输出里会遮掉。遮掉是尽量做——拿到凭证使用权的员工还是能用它。

这些我们很想知道（不止这些）：不用主人的登录或配对过的设备就进了 Opero；抢先认领刚装好的 Opero；员工**不经过你允许的命令**就读到保险箱、数据库或别的员工的会话；git / 编译 / 发文件这些环节让员工的代码以 Opero 的账号跑起来、或者把令牌带出去；绕过只读判断、确认卡片或限流；让 Agent 执行不是你的 Opero 签名的活。
