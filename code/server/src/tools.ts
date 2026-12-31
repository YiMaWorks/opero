// Opero 给 AI 员工的 MCP 工具（经 mcp.ts 转过来）。账号都在 Opero 这边用，AI 只拿到结果。
// 要你决定的（审核、确认、选方案、危险命令、改数据）先在会话里发一张卡片，等你点了再回给 AI。
import fs from 'node:fs'
import path from 'node:path'
import * as hosts from './hosts.ts'
import * as agents from './agents.ts'
import { cfg } from './config.ts'
import { all, db, del, get, kvGet, kvSet, put, uid } from './db.ts'
import { emit } from './bus.ts'
import { addMsg, audit, empSays, getMsg, listAudit, patchMsg, patchSession, sessionFor, system, syncWaiting } from './chat.ts'
import { CATASTROPHIC, DANGER, execOn, isReadOnly, writeWhy } from './ssh.ts'
import { isReadSql, resultText, runQuery } from './dbconn.ts'
import { git, syncWorkspace } from './git.ts'
import * as runner from './runner.ts'
import { switchAndTell } from './branch.ts'
import type { Card, Credential, DataSource, Deploy, Employee, Issue, KbDoc, LogSource, ProjectLog, Release, SavedQuery, Server, ServerDir, Trigger, Workspace } from './types.ts'
import { HttpError, match, type Ctx } from './http.ts'
import * as notify from './notify.ts'
import * as hub from './notifyhub.ts'
import { makeTrigger } from './triggers.ts'
import { applyDirs, cleanDirs, cleanLogs } from './serverdirs.ts'
import * as pipes from './pipelines.ts'
import { deployProtected, isProtected } from './env.ts'
import { buildNeed, checkCommand, policyOf } from './policy.ts'
import { hostRes } from './resources.ts'
import { buildScan } from './logscan.ts'
import * as issues from './issues.ts'
import * as trust from './trust.ts'
import * as sms from './sms.ts'
import * as debug from './debug.ts'
import * as logwatch from './logwatch.ts'
import * as derived from './derived.ts'
import * as projconfig from './projconfig.ts'
import * as releases from './releases.ts'
import { CERT_TYPES, certType, signFile } from './signing.ts'
import { providerName } from './build.ts'
import * as build from './build.ts'
import * as buildjobs from './buildjobs.ts'
import * as prs from './prs.ts'
import * as dns from './dns.ts'
import * as inbox from './inbox.ts'
import { fillSecrets } from './secrets.ts'
import { delSecret, getSecret, scrub, setSecret } from './vault.ts'
import * as packages from './packages.ts'
import * as egress from './egress.ts'
import * as permissions from './permissions.ts'
import crypto from 'node:crypto'
import { IMAGE_PROVIDERS, canDraw, generate, parseSize } from './imagegen.ts'

type Run = { emp: string; sid: string; runId: string }
/** images：给 AI 看的图（调试机的截图），base64 + 类型；MCP 里变成 image 内容 */
export interface ToolResult { text: string; isError?: boolean; images?: { data: string; mimeType: string }[] }

const S = (props: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties: props, required })
const str = (description: string) => ({ type: 'string', description })

export const TOOLS = [
  { name: 'approve', description: 'Permission check used by Claude Code before running a tool (internal).', inputSchema: S({ tool_name: { type: 'string' }, input: { type: 'object' } }) },
  { name: 'list_servers', description: 'List the servers the owner connected to Opero (name, environment, OS, online, CPU/memory/disk, registered logs). No credentials.', inputSchema: S({}) },
  { name: 'server_exec', description: 'Run a shell command on one of the owner\'s servers through Opero (Opero holds the SSH credentials; you only get the output). Read-only commands run right away, production included — combine them freely (cd, ;, &&, |, for loops, 2>/dev/null, $(…), docker exec <container> <read-only command>) as long as every part only reads. Anything that writes (redirect to a file, rm, restart…) may need the owner to approve a card first, so keep looking and changing in separate calls. Always say why.', inputSchema: S({ server: str('server name or id from list_servers'), command: str('shell command'), reason: str('one line: why you need this') }, ['server', 'command', 'reason']) },
  { name: 'list_databases', description: 'List the databases the owner connected (name, kind, environment, writable, tables). A connection without db is a whole server/instance: "dbs" lists the databases you can pick with db_query\'s db.', inputSchema: S({}) },
  { name: 'db_query', description: 'Run SQL on one of the owner\'s databases through Opero. SELECT/SHOW/EXPLAIN run in a read-only transaction (15 s timeout, 200 rows max, sensitive columns masked). Writes only on databases marked writable and always need the owner to approve.', inputSchema: S({ database: str('connection name or id from list_databases (or a database name inside one)'), db: str('whole-instance connections: which database to run in (one of its dbs); MySQL can also use db.table in the SQL'), sql: str('one SQL statement'), reason: str('one line: why') }, ['database', 'sql', 'reason']) },
  { name: 'switch_branch', description: 'Switch your project (workspace) to another Git branch. Every employee of this project shares the same checkout, so they all switch with you; uncommitted changes are stashed first. Use when the owner asks to work on another branch.', inputSchema: S({ branch: str('branch name (existing local or remote branch, or a new one)') }, ['branch']) },
  { name: 'git_sync', description: 'Fetch the latest code of your workspace from its Git remote with the owner\'s token (you cannot fetch/pull/push yourself), optionally rebase onto it and push your commits. Commit first if you want to push.', inputSchema: S({ workspace: str('workspace name or id (default: yours)'), rebase: { type: 'boolean', description: 'rebase current branch onto its upstream (default true, only when clean)' }, push: { type: 'boolean', description: 'push HEAD to origin (default false)' } }) },
  { name: 'ask_owner', description: 'Ask the owner to pick one of a few options (shown as a card in the chat). Waits for the answer (up to 30 minutes) and returns the chosen option.', inputSchema: S({ question: str('the question'), options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6 }, recommend: { type: 'integer', description: 'index of the option you recommend' } }, ['question', 'options']) },
  { name: 'confirm', description: 'Ask the owner to approve something irreversible or production-affecting before you do it (a card with the details). Waits for the answer and returns approved / denied.', inputSchema: S({ title: str('what you want to do, short'), detail: str('the exact command / change'), why: str('why, and what could go wrong'), danger: { type: 'boolean', description: 'true = the owner must verify identity' } }, ['title', 'detail', 'why']) },
  { name: 'send_card', description: 'Post a structured card to the owner (title, optional tag, key/value rows, optional buttons). Does not wait; if the owner taps a button you receive it as a new message.', inputSchema: S({ title: str('title'), tag: str('small tag, e.g. 已完成 / 要你看'), rows: { type: 'array', items: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 } }, buttons: { type: 'array', items: { type: 'string' }, maxItems: 3 } }, ['title']) },
  { name: 'send_file', description: 'Send a file or image from your working directory to the owner in the chat.', inputSchema: S({ path: str('absolute path'), name: str('display name (optional)') }, ['path']) },
  { name: 'image_generate', description: 'Generate images from a text prompt (photos, avatars, illustrations, icons, UI mockups…) with an AI image model, using an AI key the owner granted you; Opero calls the API, you never see the key. Works with these AI credentials: 通义千问（阿里云百炼） → 通义万相 (default wan2.2-t2i-plus; also wan2.2-t2i-flash, qwen-image), OpenAI → gpt-image-1, 豆包（火山方舟） → Seedream, 智谱 GLM → CogView, 硅基流动 → Kolors. Images land in <your home>/images/ (paths returned, so you can crop / resize / commit them) and, unless send=false, show up in the chat for the owner. Each image costs money: make 1 first to check the style, then the rest. Write the prompt in Chinese for 通义 / 豆包 / 智谱. No key granted → it tells you which one to ask for.', inputSchema: S({ prompt: str('what to draw: subject, style, composition, lighting, background'), negative_prompt: str('what to avoid (通义万相 / 硅基流动 only)'), size: str('WIDTHxHEIGHT, 512–2048 each, default 1024x1024'), n: { type: 'integer', minimum: 1, maximum: 4, description: 'how many images, default 1' }, model: str('model id (optional, default per provider)'), credential: str('AI credential name or id (optional, default: the first one you may use that can draw)'), name: str('file name prefix, e.g. avatar-f01 (optional)'), send: { type: 'boolean', description: 'show the images in the chat (default true)' } }, ['prompt']) },
  { name: 'kb_search', description: 'Search the shared knowledge base (specs, API docs, product notes, conventions) that all employees use. Returns matching docs with a snippet.', inputSchema: S({ query: str('words to look for') }, ['query']) },
  { name: 'kb_get', description: 'Read one knowledge-base doc in full.', inputSchema: S({ id: str('doc id or exact name') }, ['id']) },
  { name: 'kb_save', description: 'Add or update a knowledge-base doc (by name) so every employee can use it.', inputSchema: S({ name: str('doc name'), kind: { type: 'string', enum: ['产品说明', '接口文档', '客户信息', '规范', '其它'] }, summary: str('one line'), body: str('markdown') }, ['name', 'body']) },
  { name: 'list_employees', description: 'List the other AI employees (id, name, role) you can delegate to.', inputSchema: S({}) },
  { name: 'delegate', description: 'Hand a task to another employee. It shows up in that employee\'s chat and it starts working on it.', inputSchema: S({ employee: str('employee id, name, or position tag (role)'), message: str('the task, with all context it needs') }, ['employee', 'message']) },
  { name: 'log_scan', description: 'Analyse logs on a server without dumping them. mode: hist = matching lines per minute/10 min/hour (when did it start, is it still happening); first = first occurrences with following lines (stack traces); last = latest occurrences; top = error kinds and failing lines, counted (numbers/ids folded); grep = matching lines. Default pattern matches ERROR/Exception/FATAL/Traceback. Give neither file nor service to scan every log the owner registered on that server (list_servers shows them). Read-only.', inputSchema: S({ server: str('server name or id'), file: str('absolute log file path (may contain *)'), service: str('or a systemd service name (journalctl)'), mode: { type: 'string', enum: ['top', 'hist', 'first', 'last', 'grep'] }, grep: str('extended regex to match (optional)'), since_min: { type: 'integer', description: 'journalctl only: last N minutes (default 60)' }, bucket: { type: 'string', enum: ['1m', '10m', '1h'] }, limit: { type: 'integer' }, before: { type: 'integer' }, after: { type: 'integer' }, rotated: { type: 'boolean', description: 'also read rotated files (.1, .gz)' } }, ['server']) },
  { name: 'file_write', description: 'Write a file on one of the owner\'s servers (config files etc.). The old file is backed up next to it first (<path>.bak-<time>). Always needs the owner to approve a card. Use {{secret:<credential name>}} for passwords/keys — Opero fills them in, you never see them. For a project\'s .env / app config values use project_config instead (kept per environment, written on every release).', inputSchema: S({ server: str('server name or id'), path: str('absolute path'), content: str('full new content'), reason: str('one line: why') }, ['server', 'path', 'content', 'reason']) },
  { name: 'sms', description: 'Send SMS with an SMS credential the owner saved (凭证 → 短信: Aliyun SMS / Tencent Cloud SMS / AWS SNS). check = free: whether the signature and templates are approved, template text and variables, AWS sandbox status. send = really send (costs money, goes to real phones): the owner approves a card first; China providers send a template (template code / id + params: Aliyun {name: value}, Tencent ["value1", "value2"]), AWS sends text. For the project\'s own code use the credential in project config instead ({{secret:<name>}} = the AccessKey secret; AccessKey id, signature and templates are visible fields).', inputSchema: S({ action: { type: 'string', enum: ['check', 'send'] }, credential: str('SMS credential name'), to: str('send: phone numbers, comma separated (+country code for non-China numbers)'), template: str('send: template code / id (default: the first one)'), params: { description: 'send: template variables — object for Aliyun, array for Tencent' }, text: str('send: text (AWS only)'), reason: str('send: why (shown on the card)') }, ['action', 'credential']) },
  { name: 'debug_status', description: 'Debug machines: the owner\'s Mac running the Opero desktop app, connected to Opero. Shows each machine (online / last seen, whether the owner allowed control), its devices (Android phones, emulators, Chrome / Safari) with screen size, who is using what and who is queued — and what you hold or wait for. Things a Linux server cannot do (real phones, emulators, Unity / Cocos games on a device, pages only reachable from the Mac) go through a debug machine.', inputSchema: S({}) },
  { name: 'debug_use', description: 'Take a device on a debug machine before using it (debug_device / debug_browser also take a free one automatically). One employee per device (Chrome: one isolated window each). If it is busy you are queued and told your position right away — do not wait, do other work; Opero messages you when it is your turn (come within a few minutes or it goes to the next). A device you do not touch for a few minutes is released automatically. An emulator that is off is started for you.', inputSchema: S({ device: str('device name or id (debug_status); empty = any free one of that kind'), kind: { type: 'string', enum: ['android', 'chrome', 'safari'], description: 'kind when no device given (default android)' }, task: str('what you are testing, a few words (shown to the owner and to whoever queues behind you)'), machine: str('debug machine name (only if there are several)') }, ['task']) },
  { name: 'debug_release', description: 'Give back a debug device when you are done (the next one in the queue gets it). No device = everything you hold.', inputSchema: S({ device: str('device name or id') }) },
  { name: 'debug_device', description: 'Drive an Android phone / emulator or an iPhone / iOS simulator (platform: ios) on a debug machine. Coordinates are in the device\'s real pixels (debug_status shows w × h; screenshots say it too). After tap / swipe / longpress / text / key a screenshot comes back automatically. Games (Unity / Cocos) draw everything themselves: use screenshot + tap by coordinates; ui only helps normal apps. Actions: install (path = an apk / ipa / zipped .app in your work dir, package = "android:test" / "ios:test" slot of your project, or built: true = what this debug machine last built for your project — no download), launch / stop / clear / uninstall (package name; on iOS the bundle id), screenshot, tap {x,y}, swipe {x1,y1,x2,y2,ms}, longpress {x,y,ms}, text {text}, key {key: back|home|enter|recents}, ui (element tree), logs {package, since seconds, grep} — includes the app\'s crash, Unity and Cocos logs, perf {package} (fps / memory / CPU), record {sec ≤ 30} (video to the owner), emulator_start / emulator_stop.', inputSchema: S({ action: { type: 'string', enum: ['install', 'launch', 'stop', 'clear', 'uninstall', 'screenshot', 'tap', 'swipe', 'longpress', 'text', 'key', 'ui', 'logs', 'perf', 'record', 'emulator_start', 'emulator_stop'] }, device: str('device name or id (default: the one you hold / a free Android)'), platform: { type: 'string', enum: ['android', 'ios'], description: 'default android; ios = iPhone / iOS simulator' }, path: str('install: apk path in your work dir'), built: { type: 'boolean', description: 'install: the package this debug machine last built for your project' }, package: str('install: "android:test" style slot of your project; launch / stop / logs / perf: the app package name, e.g. com.demo.game'), x: { type: 'number' }, y: { type: 'number' }, x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, ms: { type: 'number' }, text: str('text to type'), key: { type: 'string', enum: ['back', 'home', 'enter', 'recents'] }, since: { type: 'number', description: 'logs: last N seconds (default 120)' }, grep: str('logs: only lines containing this'), sec: { type: 'number' }, task: str('what you are testing (only needed the first time)') }, ['action']) },
  { name: 'debug_browser', description: 'A browser on a debug machine — for pages only the Mac can reach (its own / LAN dev servers, an intranet over the owner\'s VPN) or Safari. Ordinary web testing you can do on your Linux server with a headless browser; do not use this for that. Chrome: you get your own isolated window (not the owner\'s profile). Actions: open {url, width, height, mobile}, click {selector | x,y}, type {selector, text}, scroll {dy: pixels, + down / − up, default 600; x,y = where the mouse is, optional}, eval {js} (read values only), console (errors since open), network (failed requests), screenshot, close. Screenshots come back after open / click / type / scroll.', inputSchema: S({ action: { type: 'string', enum: ['open', 'click', 'type', 'scroll', 'eval', 'console', 'network', 'screenshot', 'close'] }, browser: { type: 'string', enum: ['chrome', 'safari'], description: 'default chrome' }, url: str('open'), width: { type: 'number' }, height: { type: 'number' }, mobile: { type: 'boolean' }, selector: str('CSS selector'), x: { type: 'number' }, y: { type: 'number' }, dy: { type: 'number', description: 'scroll: pixels, + down / − up (default 600)' }, text: str('type'), js: str('eval'), task: str('what you are testing (only needed the first time)') }, ['action']) },
  { name: 'debug_testflight', description: 'Upload an iOS build to TestFlight from a debug machine (needs an "App Store Connect API Key" credential the owner saved under signing certificates and gave you). built: true = the ipa this debug machine last built for your project (build component where=debug, debug.tool=xcode, exportMethod app-store); or path = an ipa in your work dir. The owner approves a card first (it goes to Apple). Returns the upload result; processing on Apple\'s side takes a while.', inputSchema: S({ credential: str('App Store Connect API Key credential name'), built: { type: 'boolean' }, path: str('ipa path in your work dir'), note: str('what this build is (shown on the card)') }, ['credential']) },
  { name: 'debug_miniprogram', description: 'WeChat mini program on a debug machine (WeChat DevTools / miniprogram-ci only run on Mac / Windows): the Mac fetches your project at a commit and runs it. preview = QR code to scan on a phone (sent to the owner\'s chat too); upload = upload as a development version (version + desc; the owner approves a card first; submitting for review stays in the WeChat backend); test = run the project\'s automated tests (miniprogram-automator) and return the output. credential = the WeChat mini program credential (AppID; upload uses its code upload key).', inputSchema: S({ action: { type: 'string', enum: ['preview', 'upload', 'test'] }, credential: str('WeChat mini program credential name'), dir: str('mini program folder in the repo (where project.config.json is; default repo root)'), commit: str('commit / branch (default: your project branch)'), version: str('upload: version, e.g. 1.2.3'), desc: str('upload: what changed'), cmd: str('test: command to run in dir (default npm test)') }, ['action', 'credential']) },
  { name: 'debug_hw', description: 'Hardware plugged into a debug machine (ESP32 boards, serial devices, Bluetooth). ports = list serial ports; flash = write firmware with esptool (built: true = what this machine last built for your project, or path = a .bin in your work dir; chip, baud, offset default 0x0 for a merged image); monitor = read the serial port for sec seconds (≤ 60; reset: true resets the board first) and return the output; ble_scan = scan Bluetooth LE devices for sec seconds. A port is used by one employee at a time (same queue rules as phones).', inputSchema: S({ action: { type: 'string', enum: ['ports', 'flash', 'monitor', 'ble_scan'] }, port: str('serial port, e.g. /dev/cu.usbserial-0001 (default: the only one)'), baud: { type: 'number', description: 'default 115200 (flash: 460800)' }, chip: str('flash: esp32 / esp32s3 / esp32c3… (default auto)'), offset: str('flash: default 0x0'), built: { type: 'boolean' }, path: str('flash: .bin in your work dir'), sec: { type: 'number' }, reset: { type: 'boolean' }, grep: str('monitor: only lines containing this'), task: str('what you are testing (only needed the first time)') }, ['action']) },
  { name: 'less_confirm', description: 'Fewer confirmations for you (shown to the owner as a switch in your profile): status = whether it is on and which kinds the owner already let through; on = turn it on (review mode becomes auto: dev / test changes run directly; production confirm cards get a button "agree, don\'t ask again for 2 hours for the same kind" — same server, same database, same release target). Turning it on loosens safety, so the owner approves a card in person: just call it when the owner asks, never tell the owner to change it in the web page. off = turn it off and drop all let-throughs; revoke = drop one (key from status) or all. Obviously dangerous things (drop table, force push, deleting shallow dirs…) and loosening security still ask every time.', inputSchema: S({ action: { type: 'string', enum: ['status', 'on', 'off', 'revoke'] }, key: str('revoke: which kind (key from status); empty = all') }, ['action']) },
  { name: 'my_permissions', description: 'See every permission in Opero and whether you have it: all credentials (name, group, kind, environment, scope — never values) marked granted / not-granted / owner-only, the domains whose DNS you may change, and your review mode. Knowing is not having: to use one you do not have, call request_permission.', inputSchema: S({}) },
  { name: 'request_permission', description: 'Ask the owner for a permission you do not have yet (see my_permissions): kind credential (an existing credential, by name) or domain (change that domain\'s DNS). Posts a card the owner approves with one tap; it never expires. Does NOT wait: keep doing work that does not need it; when the owner decides, Opero tells you in the chat. For a brand-new credential that does not exist yet use request_credential.', inputSchema: S({ kind: { type: 'string', enum: ['credential', 'domain'] }, name: str('credential name or domain'), why: str('what you need it for (shown to the owner)') }, ['kind', 'name', 'why']) },
  { name: 'list_credentials', description: 'List the credentials the owner allowed employees to use (names only, never values). Put {{secret:<name>}} in a server_exec command or file_write content and Opero fills in the value; output is masked.', inputSchema: S({}) },
  { name: 'issue_list', description: 'The project\'s to-do list ("待处理"): things employees recorded for the owner to handle — production problems from logs, code bugs, improvement ideas, decisions for the owner, unfinished work. Default: your project, still open (new / fixing / later). id, kind, title, status, severity, detail.', inputSchema: S({ workspace: str('project name or id (default: yours; "all" = every project)'), status: { type: 'string', enum: ['new', 'checking', 'fixing', 'fixed', 'known', 'ignored', 'later', 'open', 'all'] }, kind: { type: 'string', enum: ['prod', 'bug', 'idea', 'decide', 'todo'] } }) },
  { name: 'issue_report', description: 'Add to the project\'s to-do list ("待处理") for the owner to handle later. Record anything you found but are not doing this round — code bugs from a review or scan, improvement ideas, things the owner must decide, the rest of unfinished work — instead of only mentioning it in chat (chat gets missed). Use items to add many at once. Same key in the same project = same entry (count goes up, nothing duplicated); an entry the owner marked "not needed" stays closed. Production problems from logs: kind prod (default) with a stable key (exception + failing class/line); a new high-severity one is shown to the owner as a card.', inputSchema: S({ title: str('short title, e.g. "支付回调签名失败"'), kind: { type: 'string', enum: ['prod', 'bug', 'idea', 'decide', 'todo'], description: 'prod production problem (default) / bug code problem / idea improvement / decide owner must decide / todo unfinished work' }, detail: str('where, how to reproduce, suggested change, options for a decision (Markdown)'), key: str('stable identity (default = title)'), severity: { type: 'string', enum: ['high', 'mid', 'low'] }, server: str('server name or id'), workspace: str('project name or id (default: yours)'), sample: str('a short log sample / stack trace'), cause: str('likely cause, if you know'), count: { type: 'integer', description: 'occurrences seen in this scan' }, items: { type: 'array', description: 'add several at once: each { title, kind?, detail?, key?, severity? } (workspace / server from the top level)', items: { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string' }, detail: { type: 'string' }, key: { type: 'string' }, severity: { type: 'string' } }, required: ['title'] } } }) },
  { name: 'issue_update', description: 'Update a to-do entry: status fixed when you handled it (note = one line on what you did); checked when you were asked to only investigate ("先查") — cause = root cause, note = suggested fix and options; it goes back to the owner to decide; known; or new to reopen.', inputSchema: S({ id: str('entry id'), status: { type: 'string', enum: ['fixed', 'checked', 'known', 'new'] }, cause: str('root cause'), note: str('short note: what you did / why not') }, ['id']) },
  { name: 'emp_create', description: 'Create a new AI employee (only if your profile allows managing employees). The owner approves a card first. Machines, databases and credentials are never granted here — the owner does that.', inputSchema: S({ name: str('a person\'s name, e.g. 思琪 / Emma (the job goes in role)'), role: str('short position tag shown after the name, e.g. 安卓开发 / 运维 / 日志值班'), title: str('one-line description of the job'), prompt: str('full role / rules prompt'), persona: str('personality / speaking style (optional)'), executor: { type: 'string', enum: ['Claude Code', 'Codex', 'Qwen Code', 'CodeBuddy Code', 'Kimi Code', 'Qoder CLI', 'MiniMax Code'] }, workspace: str('workspace name or id it works in (optional)'), host: str('server name or id to run on (optional, default: Opero itself)') }, ['name', 'title', 'prompt']) },
  { name: 'emp_update', description: 'Change another employee\'s title / role prompt / persona / workspace (only if your profile allows managing employees). The owner approves a card first. Its memory repo role section is rewritten on its next run.', inputSchema: S({ employee: str('employee id or name'), title: str('new one-line role'), prompt: str('new role prompt'), persona: str('new personality'), workspace: str('workspace name or id, or empty for its own folder') }, ['employee']) },
  { name: 'pr_create', description: 'Open a pull / merge request from the branch you work on into the workspace main branch (GitHub, GitLab, Gitee, Codeup). Opero pushes your branch first. Commit your work before calling.', inputSchema: S({ title: str('PR title'), body: str('what changed, how to test'), workspace: str('workspace (default: yours)'), target: str('target branch (default: the workspace branch)') }, ['title']) },
  { name: 'pr_status', description: 'Check a pull / merge request you opened: open / merged / closed, and whether it has conflicts. Without id: your latest ones.', inputSchema: S({ id: str('PR number / id (optional)') }) },
  { name: 'dns_list', description: 'DNS: without domain, list the domains you may change; with a domain, list its records (id, rr, type, value, ttl).', inputSchema: S({ domain: str('domain, e.g. example.com (optional)') }) },
  { name: 'dns_set', description: 'Add or update a DNS record (same rr + type is updated). Check the current records first with dns_list; after changing, verify with dig. Only domains the owner granted you.', inputSchema: S({ domain: str('domain'), rr: str('host record: @ for the root, www, api, *.app …'), type: { type: 'string', enum: ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS', 'SRV', 'CAA'] }, value: str('record value'), ttl: { type: 'integer', description: 'seconds (Aliyun: 600/1800/3600/43200/86400)' }, priority: { type: 'integer', description: 'MX only' }, why: str('one line: why') }, ['domain', 'rr', 'type', 'value', 'why']) },
  { name: 'dns_delete', description: 'Delete a DNS record by id (dns_list shows ids). Only domains the owner granted you.', inputSchema: S({ domain: str('domain'), id: str('record id'), why: str('one line: why') }, ['domain', 'id', 'why']) },
  // ---- 应用里的功能（网页那套接口；read 直接做、write 按审核方式、owner 一律主人本人确认）----
  { name: 'server_update', description: 'Rename a server, change its environment tag / production protection, or turn its Agent auto-upgrade on / off. Turning protection OFF (or moving a protected server to a non-production tag) always needs the owner to confirm in person.', inputSchema: S({ server: str('server name or id'), name: str('new name'), env: str('environment tag, e.g. 生产 / 测试 / 开发'), protect: { type: 'boolean', description: 'ask before changing things on it' }, autoUpgrade: { type: 'boolean', description: 'upgrade its Agent automatically when it is older than Opero, at a time nobody works on it (default on)' } }, ['server']) },
  { name: 'server_check', description: 'Re-check a server now: online, CPU / memory / disk, OS, Agent version.', inputSchema: S({ server: str('server name or id') }, ['server']) },
  { name: 'database_update', description: 'Rename a database or change its environment tag, protection, or whether employees may write to it. Allowing writes or removing protection always needs the owner in person.', inputSchema: S({ database: str('database name or id (list_databases)'), name: str('new name'), env: str('environment tag'), protect: { type: 'boolean' }, writable: { type: 'boolean', description: 'employees may run INSERT / UPDATE / DELETE' } }, ['database']) },
  { name: 'database_schema', description: 'Refresh a database\'s table / column list (after migrations).', inputSchema: S({ database: str('database name or id') }, ['database']) },
  { name: 'saved_query', description: 'Saved queries (shown as one-click menus for the owner): list, save, delete.', inputSchema: S({ action: { type: 'string', enum: ['list', 'save', 'delete'] }, name: str('query name'), database: str('database name or id (save)'), sql: str('SQL, ideally read-only (save)'), id: str('query id (delete)') }, ['action']) },
  { name: 'kb_delete', description: 'Delete a document from the shared knowledge base.', inputSchema: S({ id: str('doc id'), title: str('or the title') }) },
  { name: 'schedule_run', description: 'Run a scheduled / webhook task right now (schedule_list for names).', inputSchema: S({ name: str('task name or id') }, ['name']) },
  { name: 'notify_manage', description: 'The notification center (应用 → 通知). list = channels (Telegram, Slack, WeCom, DingTalk, Feishu, email, webhook), App phones, which level goes where, message types and their levels, quiet hours / repeat / alarm / fallback settings; events = recent notification records (sent / skipped + why, per-channel result); test (id = a channel, or level = send a test through the whole pipeline); update a channel (enabled, projects = only these project ids, [] = all); set_level of a message type (type, level: critical / high / normal / low / auto); config (repeatMin, quiet {on, from, to, pass}, alarm {on, everyMin, max}, fallback {on, afterMin}); send = remind the owner yourself (title, body, level up to high, key = same thing → not repeated, project). Turning reminders off, lowering a level or loosening settings needs the owner in person. Adding a channel needs its token: ask the owner (request_credential / the 通知 page). add_sms = add an SMS channel from an SMS credential the owner saved (credential, to = phone numbers, tpl = template code / id for Aliyun / Tencent; it receives only critical by default because every SMS costs money).', inputSchema: S({ action: { type: 'string', enum: ['list', 'events', 'test', 'update', 'set_level', 'config', 'send', 'add_sms'] }, credential: str('add_sms: SMS credential name'), to: str('add_sms: phone numbers, comma separated (+country code for non-China numbers)'), tpl: str('add_sms: template code / id (Aliyun / Tencent; the template should have one variable for the alert text)'), name: str('add_sms: channel name'), id: str('channel id (from list)'), enabled: { type: 'boolean' }, projects: { type: 'array', items: { type: 'string' } }, type: str('message type code (from list)'), level: { type: 'string', enum: ['critical', 'high', 'normal', 'low', 'auto'] }, repeatMin: { type: 'integer' }, quiet: { type: 'object' }, alarm: { type: 'object' }, fallback: { type: 'object' }, title: str('send: title'), body: str('send: text'), key: str('send: same thing → not repeated within the repeat window'), project: str('send: project name or id'), status: str('events: sent / partial / failed / skipped'), limit: { type: 'integer' } }, ['action']) },
  { name: 'credential_manage', description: 'Manage existing credentials without seeing their values: rename; copy (same values under a new name, e.g. to use the same key for another project — grants are not copied); grant / revoke an employee\'s use of one (granting always needs the owner in person); delete (owner in person). To get a NEW credential use request_credential.', inputSchema: S({ action: { type: 'string', enum: ['rename', 'copy', 'grant', 'revoke', 'delete'] }, credential: str('credential name or id'), name: str('new name (rename; copy: name of the copy, default「原名（副本）」)'), employee: str('employee name / role / id (grant, revoke; default: you)') }, ['action', 'credential']) },
  { name: 'audit_search', description: 'Search the operation log (who did what, when; employees and the owner).', inputSchema: S({ q: str('keyword (server, file, action…)'), who: str('employee name'), limit: { type: 'integer' } }) },
  { name: 'usage_get', description: 'Cost and usage: per employee, per project, this month vs budget.', inputSchema: S({}) },
  { name: 'budget_set', description: 'Monthly budget (USD) of an employee; 0 = no own limit. (Projects have no budget.) Raising or removing a budget needs the owner in person; lowering follows your review mode.', inputSchema: S({ employee: str('employee name / role / id'), usd: { type: 'number' } }, ['usd']) },
  { name: 'settings_get', description: 'Read the system settings (run summary, production protection, theme, language, reminder level, global budget, quick phrases, the owner\'s habits).', inputSchema: S({}) },
  { name: 'settings_set', description: 'Change system settings. Turning production protection off, raising / removing the global budget, turning off budget stop, or changing the owner\'s habits (the rules all employees follow) needs the owner in person.', inputSchema: S({ runSummary: { type: 'boolean' }, prodProtect: { type: 'boolean' }, theme: { type: 'string', enum: ['system', 'light', 'dark'] }, lang: str('auto / zh-CN / zh-TW / en / ja / de / fr / ar'), notify: { type: 'string', enum: ['decide', 'all', 'none'] }, budget: { type: 'number' }, budgetStop: { type: 'boolean' }, phrases: { type: 'array', items: { type: 'string' } }, habits: str('the owner\'s habits, one per line') }) },
  { name: 'workspace_update', description: 'Change a project\'s settings: rename, preview URL, group, commit author. (Projects always auto commit & push after each round — that is the standard, not a setting. Builds: build_set; release targets: release_target_set. Several projects into one group / rename a group: project_group.)', inputSchema: S({ workspace: str('project (default: yours)'), name: str('new name'), preview: str('preview URL'), group: str('group name to file this project under ("" = no group)'), author: str('commit author for this project, "Name <email>": Opero\'s automatic commits use it and it is written into the repo\'s local git config, so your own commits use it too; "" = back to the employee\'s name') }) },
  { name: 'project_group', description: 'Group projects so a long project list stays tidy (a group is just a name on each project; it appears when a project uses it and disappears when empty). action list: groups and ungrouped projects, plus an auto-group suggestion by repo owner. set: put projects (ids or names) into group ("" = take them out). rename: rename group from → to (to "" = dissolve; an existing name = merge). auto: group the ungrouped projects by repo owner (company / org in the repo path; 2+ projects per owner). The owner just tells you "put a, b, c into X" — do it, do not send them to a page.', inputSchema: S({ action: { type: 'string', enum: ['list', 'set', 'rename', 'auto'] }, projects: { type: 'array', items: { type: 'string' }, description: 'set: project ids or names' }, group: str('set: group name ("" = no group)'), from: str('rename: current group name'), to: str('rename: new name ("" = dissolve)') }, ['action']) },
  { name: 'ai_status', description: 'Subscription accounts include remaining usage (5-hour window and week, % left and reset time). AI executors: which are installed (Claude Code, Codex, Qwen Code, CodeBuddy Code, Kimi Code, Qoder CLI, MiniMax Code) and which accounts exist (names only), default, usage limits. Adding accounts / logging in is the owner\'s job.', inputSchema: S({}) },
  { name: 'ai_install', description: 'Install an AI executor (as the AI user, via the official script / npm) on Opero\'s machine or an Agent server.', inputSchema: S({ executor: { type: 'string', enum: ['Claude Code', 'Codex', 'Qwen Code', 'CodeBuddy Code', 'Kimi Code', 'Qoder CLI', 'MiniMax Code'] }, server: str('server name (default: Opero itself)') }, ['executor']) },
  { name: 'egress_manage', description: 'Network egress rules: when Opero itself cannot reach an address (mailbox IMAP/SMTP, notification channels like Telegram/Slack, AI keys, image generation, DNS, pipelines, code hosting APIs…), route connections to that domain (and its subdomains) through another server\'s Agent that can. action=list: rules + recent connection failures (start here when something "can\'t connect"); test: try host[:port] directly and via a server; set: add/change a rule (tests first, saves only if it connects through that server; force=true saves anyway); delete. via = server name/id with an Agent, or "direct" for an exception. lan=true (allow private/intranet addresses) needs the owner in person.', inputSchema: S({ action: { type: 'string', enum: ['list', 'test', 'set', 'delete'] }, host: str('domain, IP, URL or email address, optionally with :port (e.g. imap.gmail.com:993)'), via: str('server name or id (must have an Agent), or "direct"'), port: { type: 'integer', description: 'port to test with (default from host, else 443)' }, lan: { type: 'boolean' }, note: str('what it is for (optional)'), force: { type: 'boolean' } }, ['action']) },
  { name: 'domain_manage', description: 'Register a domain in Opero (with a DNS credential: Cloudflare API token or Aliyun AccessKey) or remove one (owner in person). Records: dns_list / dns_set / dns_delete.', inputSchema: S({ action: { type: 'string', enum: ['add', 'remove'] }, domain: str('example.com'), provider: { type: 'string', enum: ['cloudflare', 'aliyun'] }, credential: str('credential name or id (add)') }, ['action', 'domain']) },
  { name: 'sign_package', description: 'Sign an .apk / .aab in your working directory with one of the owner\'s signing certificates (you never see the keystore or passwords). Without arguments: list the certificates you may use. Writes <name>-signed.apk next to it.', inputSchema: S({ path: str('absolute path of the apk / aab (inside your workspace)'), cert: str('certificate name') }) },
  { name: 'package_list', description: 'App packages of a project (apk / aab / ipa / dmg / msix / exe / AppImage …). Every project has one slot per platform × channel (android / ios / mac / windows / linux × test / prod) and each slot keeps ONLY the latest package — uploading replaces the old one. Shows version, size, sha256, signed, who / when, share link. Use it before telling the owner where a build is.', inputSchema: S({ workspace: str('project (default: yours)') }) },
  { name: 'package_upload', description: 'Put an app package you built (a file in your working directory) into the project\'s package slot; replaces the previous one in that slot (only the latest is kept). Platform is guessed from the extension (.apk/.aab android, .ipa ios, .dmg/.pkg mac, .msix/.exe/.msi windows, .AppImage/.deb/.rpm linux). Sign android packages first (sign_package) or say signed=false. Channel test = for testers (default), prod = the release build. Do this whenever you produce an installable build — the owner downloads / shares it from the project page. Release targets set to "store as package" do this automatically.', inputSchema: S({ path: str('absolute path of the file in your working directory'), platform: { type: 'string', enum: ['android', 'ios', 'mac', 'windows', 'linux'] }, channel: { type: 'string', enum: ['test', 'prod'] }, version: str('version shown to people, e.g. 1.4.2 (default: from the file name)'), build: str('build number / versionCode (optional)'), signed: { type: 'boolean', description: 'is it signed' }, note: str('what changed (one or two lines)'), workspace: str('project (default: yours)') }, ['path']) },
  { name: 'package_get', description: 'Copy the latest package of a slot into your working directory (to test it, upload it to a store, inspect it). Returns the path.', inputSchema: S({ platform: { type: 'string', enum: ['android', 'ios', 'mac', 'windows', 'linux'] }, channel: { type: 'string', enum: ['test', 'prod'] }, workspace: str('project (default: yours)') }, ['platform']) },
  { name: 'package_share', description: 'Make (or turn off with days=0) a public download link for a slot\'s latest package, e.g. for testers to install the android build by scanning a QR code. The link keeps working when the package is replaced, until it expires (default 7 days, max 90).', inputSchema: S({ platform: { type: 'string', enum: ['android', 'ios', 'mac', 'windows', 'linux'] }, channel: { type: 'string', enum: ['test', 'prod'] }, days: { type: 'integer' }, workspace: str('project (default: yours)') }, ['platform']) },
  { name: 'inbox_list', description: 'List the owner\'s inbox (email and Slack collected by Opero): id, from, where, summary, category need / fyi / skip, done. Default: things that need the owner and are not done.', inputSchema: S({ cat: { type: 'string', enum: ['open', 'need', 'fyi', 'skip', 'all'] } }) },
  { name: 'inbox_get', description: 'Read one inbox item in full (email body is fetched from the mailbox).', inputSchema: S({ id: str('inbox item id') }, ['id']) },
  { name: 'inbox_draft', description: 'Save a reply draft for an inbox item (in the sender\'s language, plus the Chinese meaning). The owner copies and sends it — you can never send.', inputSchema: S({ id: str('inbox item id'), text: str('the draft') }, ['id', 'text']) },
  { name: 'release_list', description: 'List the release targets of the workspaces (name, servers, whether build/sign/health check is set, your release permission auto/ask/off) and their latest releases.', inputSchema: S({ workspace: str('workspace name or id (optional)') }) },
  { name: 'release_publish', description: 'Release a workspace to one of its targets: Say which branch (required): Opero takes its latest remote commit, builds / signs if configured, — or use from to ship the exact package another target (e.g. uat) already released, without rebuilding (what production should get after testing); deploys, health-checks, and rolls back automatically on failure. Push your code first. Permission per target: auto = goes right away, ask = the owner approves a card, off = refused. Inside a freeze window the owner must approve in person. Returns right away; progress shows as a card. If an auto release fails you get the reason back to fix it.', inputSchema: S({ workspace: str('workspace name or id (default: yours)'), target: str('release target name'), note: str('what is in this release'), reason: str('one line: why now'), branch: str('branch to build from (required unless from). Targets may limit branches; release_list shows them'), from: str('ship the package of an earlier successful release instead of building: a release id, or a target name = that target\'s current online version') }, ['target', 'reason']) },
  { name: 'build_info', description: 'Show how a project is built. A project can have several build components (e.g. web, Android, backend), each with its own template, command, where it builds and pipeline; release targets pick which component they ship. Per component: template (node/go/android/spring/custom), where it builds (auto = local server if it has enough resources, else the pipeline; local; pipeline), pipeline tool (Codeup Yunxiao Flow / GitHub Actions) and whether the pipeline exists, the build script contract (put release files in out/; Opero adds SHA256SUMS/VERSION/COMMIT; a deploy.sh inside the package installs it with OPERO_DIR = deploy dir), the last test build and the generated build script. Read this before changing anything.', inputSchema: S({ workspace: str('project name or id (default: your project)'), component: str('build component name or id, e.g. 网页 / 安卓 (default: all components)') }) },
  { name: 'build_set', description: 'Add or change a build component of a project (a project can have several: web, Android, backend…). component = the one to change; a new name adds a new component; remove: true deletes it (not while a release target ships it). Only pass what you want to change. where: auto (default, recommended) / local / pipeline / debug (build on the owner\'s Mac debug machine — for Unity / Cocos games and Apple apps the server cannot build; needs debug.tool, Unity also debug.method). kind: node / go / android / spring / custom (custom needs cmd: a command run at the repo root that puts the release files into out/, e.g. "bash deploy/build.sh"). Then call build_generate to (re)create the pipeline and build_try to test.', inputSchema: S({ workspace: str('project name or id (default: your project)'), component: str('build component name or id, e.g. 网页 / 安卓 (needed when the project has more than one)'), name: str('rename the component (optional)'), remove: { type: 'boolean', description: 'delete this component' }, kind: { type: 'string', enum: ['node', 'go', 'android', 'spring', 'custom'] }, where: { type: 'string', enum: ['auto', 'local', 'pipeline', 'debug'] }, debug: { type: 'object', description: 'where=debug: { tool: unity | cocos | gradle | xcode, method (Unity: static Editor build method, e.g. BuildScript.BuildAndroid), buildOpts (Cocos --build options, e.g. "platform=android;debug=true"), task / dir (gradle), out (artifact glob, default **/*.apk), timeoutMin (default 90), machine (debug machine name, default the one online); xcode: scheme (required), xcproject (.xcodeproj / .xcworkspace path, default auto), configuration (Debug / Release), exportMethod (development / ad-hoc / app-store), simulator (true = build an unsigned .app for the iOS simulator) }', properties: { tool: { type: 'string', enum: ['unity', 'cocos', 'gradle', 'xcode'] }, method: { type: 'string' }, buildOpts: { type: 'string' }, task: { type: 'string' }, dir: { type: 'string' }, out: { type: 'string' }, timeoutMin: { type: 'number' }, machine: { type: 'string' }, scheme: { type: 'string' }, xcproject: { type: 'string' }, configuration: { type: 'string' }, exportMethod: { type: 'string', enum: ['development', 'ad-hoc', 'app-store', 'enterprise'] }, simulator: { type: 'boolean' } } }, cmd: str('custom: build command'), subdir: str('code subdir (optional)'), versionFile: str('file with the version (optional)'), service: str('node/go: systemd service to restart after deploy (optional)'), provider: { type: 'string', enum: ['yunxiao', 'github', 'gitlab', 'jenkins', 'local'], description: 'pipeline tool (local = no pipeline). yunxiao needs a Codeup credential with pipeline permission, jenkins a Jenkins credential' }, credential: str('yunxiao / jenkins: credential name to use (setup_info lists them)'), job: str('jenkins: job name (default opero-<project>-<component>)') , connection: str('Yunxiao only: which Codeup service connection the pipeline uses (id or name; "" = auto: the token owner\'s first, then each in turn). Set it when build_generate says the service connection is not usable')}) },
  { name: 'build_generate', description: 'Create or update the pipeline of a build component on its pipeline tool (Codeup Yunxiao Flow: created with the owner\'s Codeup token; GitHub Actions: commits .github/workflows/opero-build-<component>.yml; GitLab: one job per component in .opero/gitlab-ci.yml; Jenkins: job opero-<project>-<component>). Safe to run again after changing settings. Push your build script changes first.', inputSchema: S({ workspace: str('project name or id (default: your project)'), component: str('build component name or id, e.g. 网页 / 安卓 (needed when the project has more than one)') }) },
  { name: 'build_try', description: 'Test-build a build component from the latest pushed commit (build only, nothing is deployed). Decides local vs pipeline like a real release. Different components can build at the same time. Returns right away; poll build_status. Fix the build script / settings from the log until it passes.', inputSchema: S({ workspace: str('project name or id (default: your project)'), component: str('build component name or id, e.g. 网页 / 安卓 (needed when the project has more than one)') }) },
  { name: 'build_status', description: 'Show the current / last test build of a build component: status, where it ran, output files, and the log.', inputSchema: S({ workspace: str('project name or id (default: your project)'), component: str('build component name or id, e.g. 网页 / 安卓 (needed when the project has more than one)') }) },
  { name: 'setup_info', description: 'Everything you need to set up building and releasing a project yourself: repo platform and token, which credentials the owner has (names only, and whether you may use them), existing pipelines on Yunxiao / Jenkins (read them with pipeline_read and reuse their build steps), Opero build settings, release targets, servers with their environment and registered deploy dirs, and what is still missing. Call this first when asked to set up build / release / deploy.', inputSchema: S({ workspace: str('project name or id (default: your project)') }) },
  { name: 'pipeline_read', description: 'Read an existing pipeline the owner already has (Yunxiao pipeline YAML or Jenkins job config.xml) so you can reuse its build / deploy steps in Opero (build_set cmd, release_target_set command). Ids come from setup_info.', inputSchema: S({ tool: { type: 'string', enum: ['yunxiao', 'jenkins'] }, id: str('Yunxiao pipeline id or Jenkins job name'), workspace: str('project (default: yours)') }, ['tool', 'id']) },
  { name: 'project_config', description: 'The project\'s configuration per release target (environment): plain values (APP_ID, callback URL…) and secrets (Token, EncodingAESKey, API keys…) kept in the vault — you never see secret values. On every release Opero writes them into the deploy dir (default .env: only the block between "# >>> Opero" and "# <<< Opero" is Opero\'s, other lines are kept; or a JSON file), owned like the deploy dir, mode 600. Use this instead of writing .env with file_write. actions: show (all targets, or target=…); set (target, key, value) a plain value; secret (target, key, credential = name, part = one item of a multi-part credential like 微信支付.apiV3Key); gen (target, key, length — a random letters+digits secret, e.g. EncodingAESKey 43, Token 32; the owner can view it in Opero to paste into another platform); unset (target, key); file (target, path relative to the deploy dir, format env / json); apply (target) = write it to the servers now and restart the service without a new release. Production targets need the owner to confirm.', inputSchema: S({ workspace: str('project (default: yours)'), action: { type: 'string', enum: ['show', 'set', 'secret', 'gen', 'unset', 'file', 'apply'] }, target: str('release target name (测试 / 生产 …)'), key: str('config key, e.g. WX_TOKEN'), value: str('set: the plain value'), credential: str('secret: credential name'), part: str('secret: which item of a multi-part credential'), length: { type: 'integer', description: 'gen: length (16–128, default 32)' }, path: str('file: path relative to the deploy dir (default .env)'), format: { type: 'string', enum: ['env', 'json'] }, why: str('one line: why (shown to the owner)') }, ['action']) },
  { name: 'release_target_set', description: 'Create or update a release target (environment) of your project: which build component it ships (build; required when the project has more than one; "none" = no build, just run the deploy command), which servers, deploy dir (registered as deployable on those servers automatically), the deploy script inside the package (default deploy.sh) or a deploy command, health-check URL, versions to keep. Targets on production (protected) servers always ask the owner before each release. Branch limits, promoteFrom and freeze windows guard releases; loosening any of them (or changing a target the owner set to "ask" into permission auto) shows the owner a card to approve in person — just call it, never tell the owner to change it in the web page. Then build_try and release_publish.', inputSchema: S({ workspace: str('project (default: yours)'), name: str('target name, e.g. 测试 / 生产'), env: str('which environment this is: 生产 / 预发 / 测试 / 开发 (optional; default = the servers\' environment tag). Marking it 生产 makes every release ask the owner'), build: str('build component name or id to ship, or "none"'), servers: { type: 'array', items: { type: 'string' }, description: 'server names or ids (list_servers)' }, dir: str('absolute deploy dir on the servers'), script: str('deploy script inside the package (default deploy.sh)'), command: str('or: command run in the deploy dir when the package has no script / nothing is built'), health: str('http(s) URL that should answer after deploy'), keep: { type: 'integer', description: 'packages kept per server for rollback (default 5)' }, package: str('instead of servers: store the built (and signed) package into the project\'s package slot, as "platform:channel", e.g. "android:test" / "ios:prod" (platform android / ios / mac / windows / linux, channel test / prod). Use this for apps: no servers, dir or deploy script needed; "none" turns it back into a server target'), permission: { type: 'string', enum: ['auto', 'ask'], description: 'auto = you may release directly (non-production only); ask = owner approves each release' }, sign: str('Android packages must be signed to install: name of an Android signing certificate you may use (build_info lists them), or "none"') , branches: { type: 'array', items: { type: 'string' }, description: 'which branches may be released here (* wildcard, e.g. ["main"] or ["release_*"]); [] = default: production targets only the project branch, others any branch' }, promoteFrom: str('only ship packages that another target (e.g. uat) released successfully — no fresh build from a branch; target name, or "none"'), freeze: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, note: { type: 'string' } }, required: ['from', 'to'] }, description: 'freeze windows: no releases in these periods (times with offset, e.g. 2026-12-12T09:00+08:00); the full list replaces the old one, [] = none. Employees releasing inside one need the owner in person; rollbacks are not blocked' }}, ['name']) },
  { name: 'cred_create', description: 'Create a NEW credential yourself instead of asking the owner — Opero generates the password / value, stores it in the vault and grants it to you; you never see it (use {{secret:<name>}} in server_exec / file_write, e.g. to write a .env). action db: with an admin database credential you can use (MySQL / MariaDB / PostgreSQL), create a database (if missing) and a dedicated account that can only touch it (access rw = full on that database, ro = read only); it is also added to the owner\'s databases. On a production instance the owner confirms a card first. action secret: a random secret (JWT_SECRET, SESSION_SECRET, signing salt…), name it like "<project> · JWT_SECRET". action ssh: an SSH key pair for one server to log in to another (deploy box → app server, backup pulls): the public key goes into authorized_keys of user on server (default: the server\'s login user), the private key is stored as an SSH credential (write it on the other box with file_write {{secret:<name>}}, mode 600). action deploy_key: a deploy key on a project\'s repository via its repo token (GitHub / GitLab / Gitee / Gitea), read-only unless write=true — for a server to git clone / pull over SSH without anyone\'s personal token. action android_keystore: a new Android signing keystore (alias, cn) — only for a NEW app; an app already published must keep its existing key. action rotate: new password / key for a credential Opero created (the database account / authorized_keys / deploy key is changed too; signing keys cannot be rotated) — then rewrite the config that uses it. Only ask the owner (request_credential) for things Opero cannot create: AI / code-platform / cloud root keys, third-party app secrets, the first admin account of a database.', inputSchema: S({ action: { type: 'string', enum: ['db', 'secret', 'ssh', 'deploy_key', 'android_keystore', 'rotate'] }, server: str('ssh: the server to put the public key on'), write: { type: 'boolean', description: 'deploy_key: allow pushing (default read-only)' }, alias: str('android_keystore: key alias (default release)'), cn: str('android_keystore: owner name in the certificate (company / app)'), admin: str('db: the admin database credential name to create with'), db: str('db: database name'), user: str('db: account name (default: same as the database)'), access: { type: 'string', enum: ['rw', 'ro'] }, name: str('name of the new credential (db: optional; secret: required)'), length: { type: 'integer', description: 'secret: length (16–128, default 40)' }, note: str('secret: what it is for'), project: str('project name or id it is for (default: yours)'), credential: str('rotate: credential name'), why: str('one line: why (shown to the owner)') }, ['action']) },
  { name: 'request_credential', description: 'Ask the owner for a key / token / account you need and cannot get yourself (e.g. a Codeup token with pipeline permission, a Jenkins API token, a GitHub token with workflow scope, a database account). Posts a card with a button that opens the right "new credential" page with step-by-step instructions; when the owner saves it, it is granted to you and you get a message to continue. Say exactly which permissions are needed and why. Before asking, check setup_info / list_credentials: if the owner already has it but did not grant it to you, say so instead (request_permission). Database accounts and random secrets you create yourself with cred_create — never ask the owner for those.', inputSchema: S({ group: { type: 'string', enum: ['代码仓库', '数据库', '服务器', '云账号', 'AI', '签名证书', '支付', '短信', '其它'] }, kind: str('type inside the group, e.g. Codeup / GitHub / GitLab / MySQL / Jenkins / 阿里云 / 阿里云短信 / 腾讯云短信 / AWS 短信'), why: str('one or two lines: what you will do with it'), perms: str('exact permissions to tick'), fields: { type: 'array', description: 'only when Opero has no form for this kind yet (built-in: database kinds, code platforms, cloud, AI (model API keys, 网易有道智云), 支付 (微信支付, 支付宝), 微信小程序, Jenkins…): the items you need, e.g. [{key:"appId",label:"AppID"},{key:"appSecret",label:"AppSecret",secret:true},{key:"privateKey",label:"私钥文件内容",secret:true,multiline:true}]. Secret items are stored encrypted in one credential; you use them as {{secret:<name>.<key>}}', items: { type: 'object', properties: { key: str('identifier'), label: str('label shown to the owner (Chinese)'), secret: { type: 'boolean' }, multiline: { type: 'boolean' }, optional: { type: 'boolean' }, hint: str('where to find it') }, required: ['key', 'label'] } } }, ['group', 'why']) },
  { name: 'schedule_list', description: 'List the scheduled / webhook tasks (triggers): id, name, when, which employee, what it is told, enabled, last run, webhook path.', inputSchema: S({}) },
  { name: 'schedule_set', description: 'Create or change a scheduled task (trigger) that hands an employee a message on a schedule or when a webhook is called. The owner just says it in chat ("每天 18:00 给我发小结") — you set it up. when: 每 N 分钟 (≥5) / 每 N 小时 / 每天 HH:MM / 工作日 HH:MM / 每周一 HH:MM / webhook. Default employee: you. Write prompt as the full instruction the employee gets each time.', inputSchema: S({ id: str('existing trigger id to change (schedule_list); omit to create'), when: str('schedule rule (see description) or "webhook"'), prompt: str('what the employee is told each time'), employee: str('employee name or id (default: you)'), name: str('short name (optional, auto)'), enabled: { type: 'boolean' }, webhook_secret: str('webhooks only: "generate" = require a signature with a new secret (returned once; put it in GitHub "Secret" / GitLab "Secret token", or sign X-Opero-Signature: sha256=HMAC-SHA256(secret, body)); "none" = no signature') }) },
  { name: 'schedule_delete', description: 'Delete a scheduled task (trigger) by id.', inputSchema: S({ id: str('trigger id') }, ['id']) },
  { name: 'server_dir_set', description: 'Register (or remove) a directory on a server: read = employees may read it, write = employees may read and write it (Opero grants the AI user ACL access), deploy = releases may deploy into it. Use when you need access to a dir or a release needs a deploy dir. Write access on production servers asks the owner first.', inputSchema: S({ server: str('server name or id'), path: str('absolute path, at least two levels'), mode: { type: 'string', enum: ['read', 'write', 'deploy'] }, note: str('what it is (optional)'), remove: { type: 'boolean' } }, ['server', 'path']) },
  { name: 'log_register', description: 'Register (or remove) a log. With workspace: add it to that project\'s log scanning (项目 → 日志: Opero reads new lines every minute and hands problems to the project\'s log employee; env 测试 = only recorded). Without workspace: register it on the server so log_scan and the owner\'s log viewer find it. kind: file (absolute path, may contain *), dir (all *.log inside), service (systemd unit), docker (container, project logs only). Find the real log locations yourself first (server_exec: ls, systemctl, docker ps, the app config).', inputSchema: S({ server: str('server name or id'), kind: { type: 'string', enum: ['file', 'dir', 'service', 'docker'] }, path: str('path, service or container name'), workspace: str('project name or id: add to its log scanning'), env: { type: 'string', enum: ['生产', '测试'] }, note: str('what it is (optional)'), remove: { type: 'boolean' } }, ['server', 'kind', 'path']) },
  { name: 'log_watch', description: 'A project\'s log scanning (项目 → 日志). When the owner asks you to watch / monitor / listen to the project\'s logs, call adopt: it adds every log Opero knows from the project\'s release targets (deploy directory, the systemd service restarted after deploy; test targets as 测试 = only recorded), makes you the responsible employee if none is set, and turns scanning on — then add anything else with log_register workspace=…. show (logs, state, rules, recent issues, suggestions), set (on, employee = who gets the problems, levelRule = also catch ERROR / FATAL lines), rule_add (name, match = keyword or /regex/, level critical / high / normal, exclude), rule_remove (rule = id or name), ignore (text: lines containing it are not problems any more), scan (scan now). Logs are added with log_register workspace=…', inputSchema: S({ workspace: str('project name or id (default: yours)'), action: { type: 'string', enum: ['show', 'adopt', 'set', 'rule_add', 'rule_remove', 'ignore', 'scan'] }, on: { type: 'boolean' }, employee: str('employee name or id'), levelRule: { type: 'boolean' }, name: str('rule name'), match: str('keyword or /regex/'), level: { type: 'string', enum: ['critical', 'high', 'normal'] }, exclude: str('rule: not a hit if the line also has these words'), rule: str('rule id or name'), text: str('ignore: text') }, ['action']) },
  { name: 'release_status', description: 'Show recent releases (or one by id): steps, error, and the last part of the build / deploy output.', inputSchema: S({ id: str('release id (optional)'), workspace: str('workspace name or id (optional)') }) },
]

const RO_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch', 'TodoWrite', 'TodoRead', 'NotebookRead', 'Task', 'BashOutput', 'KillShell', 'ExitPlanMode', 'ListMcpResourcesTool', 'ReadMcpResourceTool'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

const ok = (text: string): ToolResult => ({ text })
const fail = (text: string): ToolResult => ({ text, isError: true })

const WAITING = (t: string) => `主人还没回「${t}」。卡片一直留在聊天里（不会过期），主人点了 Opero 会在聊天里告诉你；那时同一件事再做一次就直接放行。现在别等、也别重复发：不依赖它的先做，做不了就把这一轮停下，说清楚卡在哪。`
export async function callTool(run: Run, name: string, args: any): Promise<ToolResult> {
  try { return await callTool0(run, name, args) } catch (e) {
    if (!(e instanceof StillWaiting)) throw e
    // Claude Code 的权限提问工具要回固定格式
    return name === 'approve' ? ok(JSON.stringify({ behavior: 'deny', message: WAITING(e.message) })) : ok(WAITING(e.message))
  }
}
async function callTool0(run: Run, name: string, args: any): Promise<ToolResult> {
  const emp = get<Employee>('employees', run.emp)
  if (!emp) return fail('员工不在了')
  args = args ?? {}
  switch (name) {
    case 'approve': return approve(run, emp, args)
    case 'list_servers': return ok(JSON.stringify(all<Server>('servers').map((s) => ({ id: s.id, name: s.name, env: s.env, os: s.os, online: s.online, cpu: s.cpu, mem: s.mem, disk: s.disk, logs: s.logSrc?.length ? s.logSrc.map((l) => `${l.kind}:${l.path}${l.note ? ` (${l.note})` : ''}`) : undefined })), null, 1))
    case 'server_exec': return serverExec(run, emp, args)
    case 'list_databases': return ok(JSON.stringify(all<DataSource>('dataSources').map((d) => ({ id: d.id, name: d.name, kind: d.kind, env: d.env, db: d.db || '（整个实例）', ...(d.db ? {} : { dbs: d.dbs ?? [] }), writable: d.writable, tables: d.tables.map((t) => `${t.name}(${t.cols.join(',')})`) })), null, 1))
    case 'db_query': return dbQuery(run, emp, args)
    case 'git_sync': return gitSync(emp, args)
    case 'switch_branch': {
      const w = emp.workspace ? get<Workspace>('workspaces', emp.workspace) : undefined
      if (!w) return fail('你没有项目')
      const others = all<Employee>('employees').filter((e) => e.id !== emp.id && e.workspace === w.id && runner.isWorking(e.id))
      if (others.length) return fail(`${others.map((e) => e.name).join('、')} 也在这个项目里干活，等它做完再切`)
      try { const r = await switchAndTell(w, String(args.branch ?? '').trim(), emp.name); return ok(r.msg) } catch (e) { return fail((e as Error).message) }
    }
    case 'ask_owner': return askOwner(run, emp, args)
    case 'confirm': {
      const a = await confirmCard(run, emp, { title: String(args.title ?? ''), detail: String(args.detail ?? ''), why: String(args.why ?? ''), danger: !!args.danger })
      return ok(a ? 'approved' : 'denied')
    }
    case 'less_confirm': return lessConfirm(run, emp, args)
    case 'debug_status': return debugStatus(emp)
    case 'debug_use': return debugUse(emp, args)
    case 'debug_release': return debugRelease(emp, args)
    case 'debug_device': return debugDevice(emp, args)
    case 'debug_browser': return debugBrowser(emp, args)
    case 'debug_testflight': return debugTestflight(run, emp, args)
    case 'debug_miniprogram': return debugMiniprogram(run, emp, args)
    case 'debug_hw': return debugHw(emp, args)
    case 'sms': return smsTool(run, emp, args)
    case 'my_permissions': return ok(JSON.stringify(permissions.catalog(emp), null, 1))
    case 'request_permission': {
      const r = permissions.request(emp, args.kind, String(args.name ?? ''), String(args.why ?? ''))
      return /^已经发给主人/.test(r) ? ok(r) : fail(r)
    }
    case 'send_card': return sendCard(emp, args)
    case 'send_file': return await sendFile(emp, args)
    case 'image_generate': return await imageGenerate(emp, args)
    case 'kb_search': return kbSearch(String(args.query ?? ''))
    case 'kb_get': {
      const d = findKb(String(args.id ?? ''))
      return d ? ok(`# ${d.name}\n\n${d.body ?? d.summary}`) : fail('没有这份资料')
    }
    case 'kb_save': return kbSave(emp, args)
    case 'list_employees': return ok(JSON.stringify(all<Employee>('employees').filter((e) => e.id !== emp.id).map((e) => ({ id: e.id, name: e.name, role: e.role, title: e.title, working: runner.isWorking(e.id) })), null, 1))
    case 'delegate': return delegate(emp, args)
    case 'log_scan': return logScan(emp, args)
    case 'file_write': return fileWrite(run, emp, args)
    case 'list_credentials': return ok(JSON.stringify(all<Credential>('credentials').filter((c) => c.aiAllowed && emp.creds?.includes(c.id)).map((c) => ({ name: c.name, group: c.group, kind: c.kind, env: c.env, ...(c.meta?.appid ? { appid: c.meta.appid } : {}), ...(c.meta?.parts ? { use: c.meta.parts.split(',').map((p) => `{{secret:${c.name}.${p}}}`) } : {}) })), null, 1) + '\n（只列主人给你开了的；要别的请主人在你的档案「能用的凭证」里勾上）')
    case 'issue_list': return issueList(emp, args)
    case 'issue_report': return issueReport(emp, args)
    case 'issue_update': try { const i = issues.update(emp, args); return ok(`已更新：${i.title} → ${i.status}`) } catch (e) { return fail((e as Error).message) }
    case 'emp_create': return empCreate(run, emp, args)
    case 'emp_update': return empUpdate(run, emp, args)
    case 'sign_package': return signPackage(emp, args)
    case 'server_update': return serverUpdate(run, emp, args)
    case 'server_check': return serverCheck(run, emp, args)
    case 'database_update': return databaseUpdate(run, emp, args)
    case 'database_schema': return databaseSchema(run, emp, args)
    case 'saved_query': return savedQuery(run, emp, args)
    case 'kb_delete': return kbDelete(run, emp, args)
    case 'schedule_run': return scheduleRun(run, emp, args)
    case 'notify_manage': return notifyManage(run, emp, args)
    case 'credential_manage': return credentialManage(run, emp, args)
    case 'audit_search': return auditSearch(args)
    case 'usage_get': { const r = await callApi('GET', '/api/usage/detail'); return r.ok ? ok(JSON.stringify(r.data, null, 1).slice(0, 20000)) : fail(r.msg) }
    case 'budget_set': return budgetSet(run, emp, args)
    case 'settings_get': return ok(JSON.stringify({ runSummary: true, prodProtect: true, budget: 0, budgetStop: false, ...kvGet<Record<string, unknown>>('settings', {}) }, null, 1))
    case 'settings_set': return settingsSet(run, emp, args)
    case 'workspace_update': return workspaceUpdate(run, emp, args)
    case 'project_group': return projectGroup(run, emp, args)
    case 'ai_status': return aiStatus()
    case 'ai_install': return aiInstall(run, emp, args)
    case 'domain_manage': return domainManage(run, emp, args)
    case 'egress_manage': return egressManage(run, emp, args)
    case 'package_list': return packageList(emp, args)
    case 'package_upload': return packageUpload(run, emp, args)
    case 'package_get': return packageGet(emp, args)
    case 'package_share': return packageShare(emp, args)
    case 'inbox_list': return ok(JSON.stringify(inbox.list({ cat: args.cat === 'all' ? undefined : (args.cat ?? 'open'), limit: 100 }).slice(0, 60).map((i) => ({ id: i.id, from: i.from, where: i.subject, summary: i.summary ?? i.snippet.slice(0, 120), cat: i.cat ?? '未分', done: !!i.done, at: new Date(i.at).toLocaleString('zh-CN') })), null, 1))
    case 'inbox_get': {
      const i = inbox.getItem(String(args.id ?? ''))
      if (!i) return fail('没有这条')
      let body = i.snippet
      if (i.kind === 'email') { try { body = await inbox.emailBody(i) } catch { /* 用摘要 */ } }
      return ok(`来自：${i.from}${i.fromAddr ? ` <${i.fromAddr}>` : ''}\n在：${i.subject}\n时间：${new Date(i.at).toLocaleString('zh-CN')}${i.url ? `\n原消息：${i.url}` : ''}\n\n${body}`)
    }
    case 'inbox_draft': {
      const i = inbox.getItem(String(args.id ?? ''))
      if (!i) return fail('没有这条')
      inbox.mark(i.id, {})
      db.prepare('UPDATE inbox SET data = ? WHERE id = ?').run(JSON.stringify({ ...i, draft: String(args.text ?? '').slice(0, 8000) }), i.id)
      emit({ t: 'inbox', item: { ...i, draft: String(args.text ?? '').slice(0, 8000) } })
      return ok('草稿已存，主人在收件箱里能看到、复制去发')
    }
    case 'dns_list': return dnsList(emp, args)
    case 'dns_set': return dnsSet(run, emp, args)
    case 'dns_delete': return dnsDelete(run, emp, args)
    case 'pr_create': return prCreate(emp, args)
    case 'pr_status': return prStatus(emp, args)
    case 'release_list': case 'list_deploys': return releaseList(args)
    case 'release_publish': case 'deploy': return releasePublish(run, emp, args)
    case 'release_status': return releaseStatus(args)
    case 'setup_info': return setupInfo(emp, args)
    case 'schedule_list': return scheduleList()
    case 'schedule_set': return scheduleSet(emp, args)
    case 'schedule_delete': {
      const t = get<Trigger>('triggers', String(args.id ?? ''))
      if (!t) return fail('没有这个定时任务（schedule_list 看 id）')
      del('triggers', t.id); emit({ t: 'del', coll: 'triggers', id: t.id }); delSecret(`hook-${t.id}`)
      audit({ via: emp.name, action: 'trigger.delete', target: t.name, level: '写', result: '成功', how: '员工' })
      return ok(`已删掉「${t.name}」`)
    }
    case 'server_dir_set': return serverDirSet(run, emp, args)
    case 'log_register': return logRegister(run, emp, args)
    case 'log_watch': return logWatchTool(run, emp, args)
    case 'pipeline_read': return pipelineRead(emp, args)
    case 'release_target_set': return releaseTargetSet(run, emp, args)
    case 'project_config': return projectConfig(run, emp, args)
    case 'request_credential': return requestCredential(emp, args)
    case 'cred_create': return credCreate(run, emp, args)
    case 'build_info': case 'build_set': case 'build_generate': case 'build_try': case 'build_status': return buildTool(name, emp, args)
  }
  return fail(`没有这个工具：${name}`)
}

// ---------- 审核（Claude Code 每次要用工具前问一下） ----------
async function approve(run: Run, emp: Employee, a: { tool_name?: string; input?: any }): Promise<ToolResult> {
  const tool = String(a.tool_name ?? '')
  const input = a.input ?? {}
  const allow = ok(JSON.stringify({ behavior: 'allow', updatedInput: input }))
  const deny = (message: string) => ok(JSON.stringify({ behavior: 'deny', message }))
  if (tool.startsWith('mcp__opero__')) return allow
  const touchesData = JSON.stringify(input).includes(cfg.data)
  if (touchesData) return deny('这是 Opero 自己的数据目录（里面有保险箱），不能碰。要用账号请用 opero 的工具。')
  if (emp.approval === 'plan') return RO_TOOLS.has(tool) ? allow : deny('现在是「只看不改」：只能读和分析，把方案写出来给主人。')
  const cmd = tool === 'Bash' ? String(input.command ?? '') : ''
  // 只读参考的项目：不许改（读可以）
  const ro = runner.readDirsOf(emp)
  const target = String(input.file_path ?? input.notebook_path ?? input.path ?? '')
  const hit = ro.find((r) => (EDIT_TOOLS.has(tool) && target.startsWith(r.dir)) || (tool === 'Bash' && String(input.command ?? '').includes(r.dir) && !isReadOnly(String(input.command ?? ''))))
  if (hit) return deny(`「${hit.name}」只给你看，不能改：要改告诉主人交给负责它的员工`)
  // 这台机器的规矩（服务器详情「给员工的规矩」）
  const pol = policyOf(get<Server>('servers', hosts.isLocal(runner.hostOf(emp)) ? 'local' : runner.hostOf(emp)))
  // 编译命令、看资源决定：先读那台现在的资源（可用内存、磁盘、核数、负载）
  const res = cmd && pol.build === 'auto' && buildNeed(cmd) ? await hostRes(runner.hostOf(emp)) : undefined
  const banned = cmd && checkCommand(cmd, pol, { res })
  if (banned) {
    audit({ via: emp.name, action: 'policy.deny', target: cmd.slice(0, 120), level: '写', result: '拒绝', how: banned })
    return deny(`${banned}（这台机器的规矩）`)
  }
  // 灾难性的直接拒绝（告诉员工原因、别换写法再试），不弹卡片；别的「自动」审核方式下一律直接跑
  const fatal = CATASTROPHIC.why(cmd)
  if (fatal) {
    audit({ via: emp.name, action: 'command.deny', target: cmd.slice(0, 120), level: '危险', result: '拒绝', how: fatal })
    return deny(`这条命令${fatal}，Opero 不让员工跑。不要换个写法再试；真要这么做，停下来在聊天里跟主人说清楚要做什么、为什么，由主人自己去做。`)
  }
  if (emp.approval === 'auto' || RO_TOOLS.has(tool)) return allow
  if (emp.approval === 'edits' && (EDIT_TOOLS.has(tool) || (tool === 'Bash' && isReadOnly(cmd)))) return allow
  // 只有主人给这个员工选了「每一步都问 / 跑命令要问」才走到这里
  const summary = cmd || String(input.file_path ?? input.path ?? input.url ?? JSON.stringify(input)).slice(0, 2000)
  const verb = tool === 'Bash' ? '跑命令' : EDIT_TOOLS.has(tool) ? '改文件' : `用 ${tool}`
  // 员工自己写的「这一步在干嘛」（Claude Code 的 Bash 带 description）：卡片先说人话，命令收起来
  const what = String(input.description ?? '').trim()
  const yes = await confirmCard(run, emp, {
    title: what || `要${verb}`, detail: summary,
    why: `你给这个员工选的审核方式是「${emp.approval === 'ask' ? '每一步都问' : '改文件自动，跑命令要问'}」（员工资料里能改成「自动」）`,
    note: what ? `${emp.name} 要${verb}` : '',
  })
  return yes ? allow : deny('主人没同意，换个办法或者问问主人')
}

/** 主人还没回（员工这边等不了更久 / 这一轮结束了）：卡片留着，callTool 接住，告诉员工别等 */
export class StillWaiting extends Error {}
/** scope：这件事属于哪一类（同一台服务器上改东西、同一个库改数据、同一个发布目标…）。员工开着「少确认」时，
 *  主人点「同意，2 小时内同类不再问」以后同类直接放行（trust.ts）。明显危险的、放宽安全的不给 scope，照样每次问 */
export async function confirmCard(run: Run, emp: Employee, o: { title: string; detail: string; why: string; danger?: boolean; note?: string; scope?: trust.Scope }): Promise<boolean> {
  const fresh = get<Employee>('employees', emp.id) ?? emp
  if (o.scope && trust.trusted(fresh, o.scope.key)) {
    const g = trust.grantsOf(fresh).find((x) => x.key === o.scope!.key)!
    audit({ via: emp.name, action: 'confirm', target: `${o.title} · ${o.detail.slice(0, 80)}`, level: o.danger ? '危险' : '写', result: '成功', how: `少确认：主人放过「${g.label}」，还有 ${trust.leftText(g.until)}` })
    return true
  }
  // 主人之前在一张没等到的卡片上同意过同一件事（30 分钟内）：直接放行
  const key = runner.preKey(emp.id, o.title, o.detail)
  const pre = runner.takePreApproved(key)
  if (pre) {
    audit({ via: emp.name, action: 'confirm', target: `${o.title} · ${o.detail.slice(0, 80)}`, level: o.danger ? '危险' : '写', result: '成功', how: pre.verified ? '主人之前验证本人后同意过（那时员工没等到）' : '主人之前同意过（那时员工没等到）' })
    return true
  }
  const less = !!o.scope && !!fresh.lessAsk
  const card: Card = {
    id: uid('c'), type: 'confirm', v: 1, state: 'open', level: o.danger ? 'danger' : 'warn',
    data: { title: o.title, tag: o.danger ? '危险' : '要你确认', detail: o.detail, why: o.why, note: o.note ?? '', pending: true, preKey: key, ...(less ? { scope: o.scope } : {}) },
    actions: [{ id: 'deny', label: '不行', style: 'ghost' }, ...(less ? [{ id: 'allow2h', label: `同意，${trust.TRUST_TEXT}内同类不再问`, style: 'default' as const }] : []), { id: 'allow', label: o.danger ? '确认执行' : '同意', style: o.danger ? 'danger' as const : 'primary' as const }],
  }
  const m = empSays(emp.id, { kind: 'card', card }, `要你确认：${o.title}`, true)
  const a = await runner.waitCard(m.id, run.runId)
  syncWaiting(run.sid)
  if (a.action === 'timeout' || a.action === 'cancel') throw new StillWaiting(o.title)
  const yes = a.action === 'allow' || a.action === 'allow2h'
  if (a.action === 'allow2h' && o.scope) trust.grant(emp.id, o.scope)
  // 主人在卡片上补了一句（「不行，先备份」「可以，但只改测试的」）：插话交给员工
  if (a.answer?.trim() && (a.action === 'allow' || a.action === 'deny')) void runner.send(emp.id, `主人对「${o.title}」${yes ? '同意了' : '没同意'}，还说：${a.answer.trim()}`).catch(() => {})
  audit({ via: emp.name, action: 'confirm', target: `${o.title} · ${o.detail.slice(0, 80)}`, level: o.danger ? '危险' : '写', result: yes ? '成功' : '拒绝', how: yes ? (a.verified ? '本人验证后同意' : '本人点「同意」') + (a.action === 'allow2h' ? `，${trust.TRUST_TEXT}内同类不再问` : '') : a.action === 'deny' ? '本人点「不行」' : '没人点 / 已停下' })
  return yes
}

async function askOwner(run: Run, emp: Employee, a: { question?: string; options?: string[]; recommend?: number }): Promise<ToolResult> {
  const options = (a.options ?? []).map(String).slice(0, 6)
  if (options.length < 2) return fail('至少给两个选项')
  const card: Card = { id: uid('c'), type: 'ask', v: 1, state: 'open', level: 'info', data: { title: String(a.question ?? ''), options, recommend: a.recommend ?? 0, pending: true }, actions: [{ id: 'ok', label: '就这样', style: 'primary' }, { id: 'later', label: '以后再说', style: 'ghost' }] }
  const m = empSays(emp.id, { kind: 'card', card }, `要你选：${card.data.title}`, true)
  const r = await runner.waitCard(m.id, run.runId)
  syncWaiting(run.sid)
  if (r.action === 'later') return ok('主人点了「以后再说」：先不决定。不要等、也不要马上再问；不依赖这个决定的先做，做不了就停下说清楚卡在哪')
  if (r.action === 'timeout' || r.action === 'cancel') throw new StillWaiting(String(card.data.title ?? ''))
  if (r.action !== 'ok' || !r.answer) return fail('主人没选')
  // 主人没选给的选项、自己写了：原话给员工
  return ok(options.includes(r.answer) ? `主人选了：${r.answer}` : `主人没选你给的选项，自己写了：${r.answer}\n照这个来；不清楚的再问。`)
}

function sendCard(emp: Employee, a: { title?: string; tag?: string; rows?: string[][]; buttons?: string[] }): ToolResult {
  const card: Card = {
    id: uid('c'), type: 'generic', v: 1, state: 'open', level: 'info',
    data: { title: String(a.title ?? ''), tag: a.tag, rows: (a.rows ?? []).filter((r) => Array.isArray(r) && r.length === 2).map((r) => [String(r[0]), String(r[1])]) },
    actions: (a.buttons ?? []).slice(0, 3).map((label, i) => ({ id: `b${i}`, label: String(label), style: i === 0 ? 'primary' : 'default', tool: 'card.reply' })),
  }
  empSays(emp.id, { kind: 'card', card }, card.data.title, !!card.actions.length && /要你|等你/.test(card.data.tag ?? ''))
  return ok('已发给主人')
}

async function sendFile(emp: Employee, a: { path?: string; name?: string }): Promise<ToolResult> {
  const p = path.posix.resolve(String(a.path ?? ''))
  // 本机的路径在 pullFromHost 里查（顺着符号链接找真文件，必须在工作目录里）
  // 员工可能跑在别的服务器上：文件在那台，先拿到 Opero 这台
  const host = runner.hostOf(emp)
  let got: { tmp: string; size: number }
  try { got = await packages.pullFromHost(host, p, 30 * 1024 * 1024) } catch (e) { return fail(/太大/.test((e as Error).message) ? '只能发 30 MB 以内的文件（安装包用 package_upload）' : `文件不存在或读不到：${(e as Error).message}`) }
  const st = { size: got.size }
  const id = uid('f')
  const name = String(a.name || path.basename(p))
  fs.renameSync(got.tmp, path.join(cfg.data, 'files', id))
  const ext = (name.split('.').pop() ?? 'file').toUpperCase().slice(0, 4)
  const image = /^(PNG|JPG|JPEG|GIF|WEBP)$/.test(ext)
  empSays(emp.id, { kind: 'file', file: { name, size: fmtSize(st.size), ext, image, url: `api/files/${id}?name=${encodeURIComponent(name)}` } }, image ? '[图片]' : `[文件] ${name}`)
  return ok('已发给主人')
}
/** 生图：挑一个员工能用、能生图的 AI Key → 出图 → 存一份给聊天、放一份到员工的 images/ → 记操作记录 */
async function imageGenerate(emp: Employee, a: { prompt?: string; negative_prompt?: string; size?: string; n?: number; model?: string; credential?: string; name?: string; send?: boolean }): Promise<ToolResult> {
  const prompt = String(a.prompt ?? '').trim().slice(0, 2000)
  if (!prompt) return fail('prompt 不能空：写清楚画什么')
  const size = parseSize(a.size)
  if (typeof size === 'string') return fail(size)
  const n = Math.min(4, Math.max(1, Math.round(Number(a.n) || 1)))
  const drawers = all<Credential>('credentials').filter((c) => c.group === 'AI' && canDraw(c.kind))
  const want = a.credential ? drawers.filter((c) => c.id === a.credential || c.name === a.credential) : drawers
  const usable = want.filter((c) => !credBlock(emp, c.id, '生图'))
  if (!usable.length) {
    if (a.credential && !want.length) return fail(`没有叫「${a.credential}」的能生图的 AI 凭证；能生图的：${drawers.map((c) => c.name).join('、') || '还没有'}`)
    if (want.length) return fail(`${credBlock(emp, want[0].id, '生图')}（也可以用 credential_manage 的 grant 请主人点一下）`)
    return fail(`主人还没有能生图的 AI Key：用 request_credential 要一个（${Object.keys(IMAGE_PROVIDERS).join('、')} 任选，比如阿里云百炼的 API Key，用来调通义万相生图）`)
  }
  const c = usable[0]
  const key = getSecret(c.id)
  if (!key) return fail(`凭证「${c.name}」里没存 Key`)
  const model = a.model?.trim() || IMAGE_PROVIDERS[c.kind].model
  const what = `${c.name} · ${model} · ${n} 张 ${size.width}x${size.height} · ${prompt.slice(0, 80)}`
  let imgs: Awaited<ReturnType<typeof generate>>
  try {
    imgs = await generate(c.kind, c.meta?.base, key, { prompt, negative: a.negative_prompt?.trim() || undefined, ...size, n, model })
  } catch (e) {
    const msg = scrub((e as Error).message, [key])
    audit({ via: emp.name, action: 'mcp.image', target: what, level: '写', result: '失败', how: msg.slice(0, 200) })
    return fail(`生图没成功：${msg}`)
  }
  const host = runner.hostOf(emp)
  const prefix = String(a.name ?? '').replace(/[^\w\-一-龥]+/g, '_').slice(0, 40) || 'image'
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
  const paths: string[] = []
  fs.mkdirSync(path.join(cfg.data, 'files'), { recursive: true })
  for (const [i, img] of imgs.entries()) {
    const id = uid('f')
    const file = path.join(cfg.data, 'files', id)
    fs.writeFileSync(file, img.data)
    const fname = `${prefix}-${stamp}${imgs.length > 1 ? `-${i + 1}` : ''}.${img.ext}`
    const dst = path.posix.join(runner.empHome(emp), 'images', fname)
    try { await packages.pushToHost(host, file, dst, crypto.createHash('sha256').update(img.data).digest('hex')); paths.push(dst) } catch (e) { paths.push(`（没放进你的目录：${(e as Error).message}）`) }
    // PNG 头里读宽高（聊天里先占好位置，不跳）
    const wh = img.ext === 'png' ? { w: img.data.readUInt32BE(16), h: img.data.readUInt32BE(20) } : {}
    if (a.send !== false) empSays(emp.id, { kind: 'file', file: { name: fname, size: fmtSize(img.data.length), ext: img.ext.toUpperCase(), image: true, url: `api/files/${id}?name=${encodeURIComponent(fname)}`, ...wh } }, '[图片]')
  }
  audit({ via: emp.name, action: 'mcp.image', target: what, level: '写', result: '成功', how: '员工生图' })
  return ok(`生成了 ${imgs.length} 张（${model}，用的凭证「${c.name}」）${a.send !== false ? '，已经发到聊天里' : ''}：\n${paths.join('\n')}`)
}

export const fmtSize = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/** 员工能不能用这个凭证：总开关开着，并且主人在员工资料「能用的凭证」里给它勾了 */
function credBlock(emp: Employee, id: string | undefined, what: string): string {
  if (!id) return ''
  const c = get<Credential>('credentials', id)
  if (!c) return ''
  if (!c.aiAllowed) return `${what}（凭证「${c.name}」）设成了只有主人本人能用`
  if (!emp.creds?.includes(c.id)) return `${what}用的凭证「${c.name}」没给你开：请主人在员工「${emp.name}」的档案 →「能用的凭证」里勾上它`
  return ''
}

// ---------- 服务器 ----------
const findServer = (k: string) => all<Server>('servers').find((s) => s.id === k || s.name === k || s.ip === k)

/** 同一台服务器上跑会改东西的命令、改文件：算一类 */
const svScope = (sv: Server): trust.Scope => ({ key: `sv:${sv.id}`, label: `在 ${sv.name} 上跑命令、改文件` })

async function serverExec(run: Run, emp: Employee, a: { server?: string; command?: string; reason?: string }): Promise<ToolResult> {
  const sv = findServer(String(a.server ?? ''))
  if (!sv) return fail('没有这台服务器（用 list_servers 看名字）')
  const command = String(a.command ?? '').trim()
  if (!command) return fail('命令是空的')
  const blocked = credBlock(emp, sv.credential, `服务器「${sv.name}」的账号`)
  if (blocked) return fail(blocked)
  const roWhy = writeWhy(command) // 空 = 只读（只是看东西：哪儿都直接跑，不问主人）
  const ro = !roWhy
  const dangerWhy = DANGER.why(command)
  const danger = !!dangerWhy
  // 这台自己设过就按它；没设过 = 像生产的标签 + 「我 → 设置」的生产保护开着
  const prod = sv.protect ?? (isProtected(sv) && !!kvGet<{ prodProtect?: boolean }>('settings', {}).prodProtect)
  if (emp.approval === 'plan' && !ro) return fail('现在是「只看不改」，只能跑只读命令')
  const banned = checkCommand(command, policyOf(sv), { hard: false })
  if (banned) return fail(`${banned}（${sv.name} 的规矩）`)
  const filled = fillSecrets(command, emp)
  if ('error' in filled) return fail(filled.error)
  if (danger || (!ro && (emp.approval !== 'auto' || prod))) {
    // 先说人话：员工说的原因当标题，为什么要确认写清楚，命令收在下面
    const reason = String(a.reason ?? '').trim()
    const whyAsk = dangerWhy ? `为什么要你确认：${dangerWhy}` : `为什么要你确认：${prod ? `${sv.name} 是${sv.env}环境，` : ''}这条命令不只是看东西（${roWhy}）`
    const yes = await confirmCard(run, emp, { title: reason || `在 ${sv.name} 上跑一条命令`, detail: command, why: `${whyAsk}。拿不准就点「不行」，员工会换个办法`, note: `在 ${sv.name}（${sv.env}）上执行`, danger: danger || isProtected(sv), scope: danger ? undefined : svScope(sv) })
    if (!yes) return fail('主人没同意')
  }
  const r = await execOn(sv, filled.text, 120_000)
  r.out = scrub(r.out, filled.secrets)
  audit({ via: emp.name, action: 'server.exec', target: `${sv.name} · ${command.slice(0, 100)}`, level: ro ? '读' : danger ? '危险' : '写', result: r.code === 0 ? '成功' : '失败', how: ro ? '只读命令，直接跑' : '写命令' })
  const out = r.out.length > 30_000 ? r.out.slice(0, 12_000) + '\n…（中间省略）…\n' + r.out.slice(-12_000) : r.out
  return { text: `[退出码 ${r.code} · ${r.ms} ms]\n${out}`, isError: r.code !== 0 }
}

async function logScan(emp: Employee, a: any): Promise<ToolResult> {
  const sv = findServer(String(a.server ?? ''))
  if (!sv) return fail('没有这台服务器（用 list_servers 看名字）')
  { const blocked = credBlock(emp, sv.credential, `服务器「${sv.name}」的账号`); if (blocked) return fail(blocked) }
  // 没指定日志：扫这台登记的全部日志（服务器详情「日志」里登记，可以多个）
  const targets: { file?: string; service?: string; label: string }[] = a.file || a.service
    ? [{ file: a.file, service: a.service, label: String(a.file ?? a.service) }]
    : (sv.logSrc ?? []).map((l) => l.kind === 'service' ? { service: l.path, label: l.path } : { file: l.kind === 'dir' ? `${l.path}/*.log` : l.path, label: l.kind === 'dir' ? `${l.path}/*.log` : l.path })
  if (!targets.length) return fail(`「${sv.name}」没登记日志：给 file（日志文件路径）或 service，或者请主人在服务器详情「日志」里登记要扫的日志`)
  const parts: string[] = []
  let okAll = true
  for (const t of targets) {
    let cmd: string
    try { cmd = buildScan({ ...a, file: t.file, service: t.service, sinceMin: a.since_min }) } catch (e) { parts.push(`== ${t.label} ==\n${(e as Error).message}`); okAll = false; continue }
    const r = await execOn(sv, cmd, 90_000)
    if (r.code !== 0 && r.code !== 1) okAll = false
    parts.push(targets.length > 1 ? `== ${t.label} ==\n${r.out.trim() || '没有匹配的行'}` : r.out)
  }
  audit({ via: emp.name, action: 'log.scan', target: `${sv.name} · ${targets.map((t) => t.label).join('、').slice(0, 200)} · ${a.mode ?? 'top'}`, level: '读', result: okAll ? '成功' : '失败', how: '只读' })
  const all = parts.join('\n\n')
  const out = all.length > 30_000 ? all.slice(0, 12_000) + '\n…（中间省略）…\n' + all.slice(-12_000) : all
  return ok(out.trim() ? out : '没有匹配的行')
}

async function fileWrite(run: Run, emp: Employee, a: { server?: string; path?: string; content?: string; reason?: string }): Promise<ToolResult> {
  const sv = findServer(String(a.server ?? ''))
  if (!sv) return fail('没有这台服务器（用 list_servers 看名字）')
  { const blocked = credBlock(emp, sv.credential, `服务器「${sv.name}」的账号`); if (blocked) return fail(blocked) }
  const p = String(a.path ?? '')
  if (!/^\/[\w./@+-]+$/.test(p) || p.includes('..')) return fail('路径要是绝对路径（字母、数字、. _ - /）')
  const content = String(a.content ?? '')
  if (content.length > 200_000) return fail('一次最多写 200 KB')
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  const filled = fillSecrets(content, emp)
  if ('error' in filled) return fail(filled.error)
  // 先自动备份再写；只有生产（受保护）的服务器、或者审核方式不是「自动」才问主人
  const prodSv = sv.protect ?? (isProtected(sv) && !!kvGet<{ prodProtect?: boolean }>('settings', {}).prodProtect)
  const yes = !prodSv && emp.approval === 'auto' ? true : await confirmCard(run, emp, { title: `改 ${sv.name} 上的文件`, detail: `${p}\n\n${content.slice(0, 1500)}${content.length > 1500 ? '\n…' : ''}`, why: String(a.reason ?? ''), danger: isProtected(sv), note: '原文件会先备份成 .bak-时间', scope: svScope(sv) })
  if (!yes) return fail('主人没同意')
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const b64 = Buffer.from(filled.text).toString('base64')
  const cmd = `set -e; if [ -e '${p}' ]; then cp -a '${p}' '${p}.bak-${ts}'; echo "已备份 ${p}.bak-${ts}"; fi; mkdir -p "$(dirname '${p}')"; printf %s '${b64}' | base64 -d > '${p}'; echo "已写入 ${p}（$(wc -c < '${p}') 字节）"`
  const r = await execOn(sv, cmd, 60_000)
  audit({ via: emp.name, action: 'server.write', target: `${sv.name} · ${p}`, level: '写', result: r.code === 0 ? '成功' : '失败', how: prodSv || emp.approval !== 'auto' ? '主人同意后执行（先备份）' : '先备份再写（不是生产，没问）' })
  return { text: scrub(r.out, filled.secrets), isError: r.code !== 0 }
}

// ---------- 签名（releases.signFile）：只认「员工能用」的签名证书、只签它工作目录里的文件 ----------
async function signPackage(emp: Employee, a: { path?: string; cert?: string }): Promise<ToolResult> {
  const certs = all<Credential>('credentials').filter((c) => c.group === '签名证书' && c.aiAllowed && emp.creds?.includes(c.id))
  if (!a.path) return ok(certs.length ? JSON.stringify(certs.map((c) => ({ name: c.name, type: CERT_TYPES[certType(c.id)], scope: c.scope, signsHere: certType(c.id) === 'android' })), null, 1) + '\n（sign_package 只能签安卓 apk / aab；苹果证书、Windows 代码签名要在 Mac / Windows 上用，App Store Connect API Key 用来传 TestFlight）' : '没有能用的签名证书：主人在「权限和凭证 → 签名证书」里上传，并允许员工用')
  const android = certs.filter((x) => certType(x.id) === 'android')
  const c = certs.find((x) => x.name === a.cert || x.id === a.cert) ?? (android.length === 1 ? android[0] : undefined)
  if (!c) return fail(certs.length ? '指定 cert（签名证书的名字）' : '没有能用的签名证书')
  const f = String(a.path)
  const ws = emp.workspace ? get<Workspace>('workspaces', emp.workspace) : undefined
  const roots = [ws?.dir, runner.empHome(emp)].filter(Boolean) as string[]
  if (!/^\/[\w./@+-]+$/.test(f) || f.includes('..') || !roots.some((r) => f.startsWith(r + '/'))) return fail('只能签你工作目录里的文件（给绝对路径）')
  const host = runner.hostOf(emp)
  const sv = get<Server>('servers', host === 'local' ? 'local' : host)
  if (!sv) return fail('找不到你干活的那台服务器')
  const r = await signFile(sv, f, c.id)
  return r.ok ? ok(r.msg) : fail(r.msg)
}

// ---------- 安装包（packages.ts）：每个项目按「端 × 渠道」一格、每格只留最新 ----------
/** 员工能动哪个项目的安装包：自己的项目；能管员工的（canManage）哪个都行 */
function pkgWs(emp: Employee, k?: string): Workspace | string {
  const w = k ? findWs(String(k)) : emp.workspace ? get<Workspace>('workspaces', emp.workspace) : undefined
  if (!w) return k ? `没有项目「${k}」` : '你没有项目：用 workspace 说是哪个项目'
  if (w.id !== emp.workspace && !emp.canManage) return `「${w.name}」不是你的项目`
  return w
}
const pkgLine = (x: packages.AppPackage) => ({ slot: packages.pub(x).slot, platform: x.platform, channel: x.channel, file: x.file, version: x.version, build: x.build, size: fmtSize(x.size), sha256: x.sha256, signed: x.signed, by: x.by, at: new Date(x.at).toLocaleString('zh-CN'), note: x.note, shareLink: x.share && x.share.until > Date.now() ? `${packages.publicBase()}/dl/${x.share.token}` : undefined })
function packageList(emp: Employee, a: { workspace?: string }): ToolResult {
  const w = pkgWs(emp, a.workspace)
  if (typeof w === 'string') return fail(w)
  const have = packages.list(w.id)
  return ok(JSON.stringify({ workspace: w.name, packages: have.map(pkgLine), emptySlots: (Object.keys(packages.PLATFORMS) as packages.Platform[]).flatMap((p) => (['test', 'prod'] as const).filter((c) => !have.some((x) => x.platform === p && x.channel === c)).map((c) => `${p}:${c}`)) }, null, 1))
}
async function packageUpload(run: Run, emp: Employee, a: { path?: string; platform?: string; channel?: string; version?: string; build?: string; signed?: boolean; note?: string; workspace?: string }): Promise<ToolResult> {
  const w = pkgWs(emp, a.workspace)
  if (typeof w === 'string') return fail(w)
  const f = String(a.path ?? '')
  const host = runner.hostOf(emp)
  if (!/^\/[^\0]+$/.test(f) || f.includes('/../') || !f.startsWith(hosts.workRoot(host) + '/')) return fail(`只能传你工作目录（${hosts.workRoot(host)} 下面）里的文件，给绝对路径`)
  const platform = a.platform ?? packages.guessPlatform(f)
  if (!packages.isPlatform(platform)) return fail('看不出是哪个端的包：用 platform 说（android / ios / mac / windows / linux）')
  const channel = a.channel ?? 'test'
  if (!packages.isChannel(channel)) return fail('channel 只能是 test 或 prod')
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  // 换掉正式包：审核方式不是「自动」就先问主人
  const old = get<packages.AppPackage>('packages', packages.idOf(w.id, platform, channel))
  if (channel === 'prod' && emp.approval !== 'auto') {
    const yes = await confirmCard(run, emp, { title: `把正式包换成 ${path.basename(f)}`, detail: `${w.name} · ${packages.PLATFORMS[platform].label} · 正式${old ? `\n现在是：${old.file}${old.version ? ` ${old.version}` : ''}（会被删掉，只留最新）` : ''}${a.note ? `\n\n${a.note}` : ''}`, why: '正式渠道的安装包每格只留一个' })
    if (!yes) return fail('主人没同意')
  }
  let tmp: string
  try { tmp = (await packages.pullFromHost(host, f, hosts.isLocal(host) ? undefined : 300 * 1024 * 1024)).tmp } catch (e) { return fail((e as Error).message) }
  try {
    const x = packages.store(w, platform, channel, tmp, { name: path.basename(f), version: a.version, build: a.build, signed: a.signed, note: a.note, by: emp.name })
    return ok(`已放进「${w.name}」安装包 · ${packages.pub(x).slot}：${x.file}${x.version ? `（${x.version}）` : ''}，${fmtSize(x.size)}${old ? `；原来的 ${old.file} 已删掉（只留最新）` : ''}。主人在项目页「安装包」里能下载、分享。`)
  } catch (e) { fs.rmSync(tmp, { force: true }); return fail((e as Error).message) }
}
async function packageGet(emp: Employee, a: { platform?: string; channel?: string; workspace?: string }): Promise<ToolResult> {
  const w = pkgWs(emp, a.workspace)
  if (typeof w === 'string') return fail(w)
  if (!packages.isPlatform(a.platform)) return fail('platform：android / ios / mac / windows / linux')
  const channel = a.channel ?? 'test'
  if (!packages.isChannel(channel)) return fail('channel 只能是 test 或 prod')
  const x = get<packages.AppPackage>('packages', packages.idOf(w.id, a.platform, channel))
  if (!x) return fail(`「${w.name}」的 ${packages.PLATFORMS[a.platform].label} · ${packages.CHANNELS[channel]} 还没有包`)
  const host = runner.hostOf(emp)
  const dst = path.posix.join(runner.empHome(emp), 'packages', `${x.platform}-${x.channel}`, x.file)
  try { await packages.pushToHost(host, packages.fileOf(x), dst, x.sha256) } catch (e) { return fail((e as Error).message) }
  return ok(`放到了 ${dst}（${x.version ?? ''} ${fmtSize(x.size)}，sha256 ${x.sha256}）`)
}
function packageShare(emp: Employee, a: { platform?: string; channel?: string; days?: number; workspace?: string }): ToolResult {
  const w = pkgWs(emp, a.workspace)
  if (typeof w === 'string') return fail(w)
  if (!packages.isPlatform(a.platform)) return fail('platform：android / ios / mac / windows / linux')
  const channel = a.channel ?? 'test'
  if (!packages.isChannel(channel)) return fail('channel 只能是 test 或 prod')
  try {
    const x = packages.share(packages.idOf(w.id, a.platform, channel), a.days === undefined ? 7 : Math.max(0, Math.round(Number(a.days))), emp.name)
    return ok(x.share ? `分享链接（${new Date(x.share.until).toLocaleDateString('zh-CN')} 前有效，换了包照样能用）：${packages.publicBase()}/dl/${x.share.token}` : '已关掉分享链接')
  } catch (e) { return fail((e as Error).message) }
}

// ---------- 应用里的功能（服务器、数据、凭证、知识库、触发器、提醒渠道、操作记录、用量、系统设置、项目、AI 执行器、域名）----------
// 直接走网页那套接口（同一份校验、同样会推给网页），每个工具一个权限等级：
//   read  = 只看，直接做；
//   write = 改东西：审核方式是「自动」直接做，否则先出确认卡片；
//   owner = 放宽安全的（取消生产保护、给员工凭证、删东西、调高预算、关提醒…）：一律出危险卡片，主人本人点（网页会验证本人），员工自己做不了。
// 接口里要「验证本人」的（403 VERIFY），也自动升级成 owner。
type Lvl = 'read' | 'write' | 'owner'
async function callApi(method: string, p: string, body?: unknown, verified = false): Promise<{ ok: true; data: any } | { ok: false; msg: string; verify?: boolean }> {
  const url = new URL(p, 'http://opero.local')
  const m = match(method, url.pathname)
  if (!m) return { ok: false, msg: '没有这个接口' }
  const c = {
    req: { headers: { host: 'localhost' }, socket: {} }, res: { headersSent: false, writableEnded: false, writeHead() {}, end() {} },
    url, params: m.params, body, ip: 'mcp', sess: { token: '', verified: verified ? Date.now() : 0, device: null },
  } as unknown as Ctx
  try { return { ok: true, data: await m.r.h(c) } } catch (e) {
    const err = e as HttpError
    return { ok: false, msg: err.message, verify: err.code === 'VERIFY' }
  }
}
/** 按权限等级做：要确认的先出卡片；接口说要验证本人的，升级成主人本人确认 */
async function gated(run: Run, emp: Employee, o: { lvl: Lvl; title: string; detail: string; why?: string }, fn: (verified: boolean) => ReturnType<typeof callApi>): Promise<ToolResult> {
  if (o.lvl !== 'read' && emp.approval === 'plan') return fail('现在是「只看不改」')
  const done = (r: Awaited<ReturnType<typeof callApi>>, how: string) => {
    if (!r.ok) return fail(r.msg)
    if (o.lvl !== 'read') audit({ via: emp.name, action: 'mcp.app', target: `${o.title}${o.detail ? ` · ${o.detail.slice(0, 120)}` : ''}`, level: o.lvl === 'owner' ? '危险' : '写', result: '成功', how })
    return ok(typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? { ok: true }, null, 1).slice(0, 20000))
  }
  if (o.lvl === 'read') return done(await fn(false), '')
  if (o.lvl === 'write' && emp.approval === 'auto') {
    const r = await fn(false)
    if (!(!r.ok && r.verify)) return done(r, '员工（审核方式：自动）')
  }
  const owner = o.lvl === 'owner'
  const yes = await confirmCard(run, emp, { title: o.title, detail: o.detail, why: o.why ?? (owner ? '这一步会放宽安全设置或删东西，只能你本人确认' : `你给这个员工选的审核方式是「${emp.approval === 'ask' ? '每一步都问' : '改文件自动，跑命令要问'}」`), danger: owner })
  if (!yes) return fail('主人没同意')
  return done(await fn(true), owner ? '主人本人确认' : '主人同意')
}
const findSv = (k?: string) => all<Server>('servers').find((s) => s.id === k || s.name === k)
const findDs = (k?: string) => all<DataSource>('dataSources').find((d) => d.id === k || d.name === k)
const findCred = (k?: string) => all<Credential>('credentials').find((c) => c.id === k || c.name === k)
const findEmpAny = (k?: string) => all<Employee>('employees').find((e) => e.id === k || e.name === k) ?? all<Employee>('employees').find((e) => e.role === k)
const PROD_WORD = /生产|正式|線上|线上|prod|production|live/i

async function serverUpdate(run: Run, emp: Employee, a: { server?: string; name?: string; env?: string; protect?: boolean; autoUpgrade?: boolean }): Promise<ToolResult> {
  const sv = findSv(a.server)
  if (!sv) return fail('没有这台服务器（list_servers 看）')
  const body: Record<string, unknown> = {}
  if (a.name !== undefined) body.name = a.name
  if (a.env !== undefined) body.env = a.env
  if (typeof a.protect === 'boolean') body.protect = a.protect
  if (typeof a.autoUpgrade === 'boolean') body.autoUpgrade = a.autoUpgrade
  if (!Object.keys(body).length) return fail('要改什么：name / env / protect / autoUpgrade')
  // 放宽：本来受保护，改完不受保护了
  const after = { env: a.env ?? sv.env, protect: typeof a.protect === 'boolean' ? a.protect : sv.protect }
  const loosen = isProtected(sv) && !isProtected(after)
  return gated(run, emp, { lvl: loosen ? 'owner' : 'write', title: `改服务器「${sv.name}」`, detail: Object.entries(body).map(([k, v]) => `${k} → ${v}`).join('，') + (loosen ? '\n（改完它不再受生产保护：员工在上面改东西不用先问你）' : '') }, (v) => callApi('PUT', `/api/servers/${sv.id}`, body, v))
}
async function serverCheck(run: Run, emp: Employee, a: { server?: string }): Promise<ToolResult> {
  const sv = findSv(a.server)
  if (!sv) return fail('没有这台服务器（list_servers 看）')
  return gated(run, emp, { lvl: 'read', title: '', detail: '' }, () => callApi('POST', `/api/servers/${sv.id}/check`))
}
async function databaseUpdate(run: Run, emp: Employee, a: { database?: string; name?: string; env?: string; protect?: boolean; writable?: boolean }): Promise<ToolResult> {
  const ds = findDs(a.database)
  if (!ds) return fail('没有这个库（list_databases 看）')
  const body: Record<string, unknown> = {}
  if (a.name !== undefined) body.name = a.name
  if (a.env !== undefined) body.env = a.env
  if (typeof a.protect === 'boolean') body.protect = a.protect
  if (typeof a.writable === 'boolean') body.writable = a.writable
  if (!Object.keys(body).length) return fail('要改什么：name / env / protect / writable')
  const loosen = (a.writable === true && !ds.writable) || (isProtected(ds) && !isProtected({ env: a.env ?? ds.env, protect: typeof a.protect === 'boolean' ? a.protect : ds.protect }))
  return gated(run, emp, { lvl: loosen ? 'owner' : 'write', title: `改数据库「${ds.name}」`, detail: Object.entries(body).map(([k, v]) => `${k} → ${v}`).join('，') }, (v) => callApi('PUT', `/api/data-sources/${ds.id}`, body, v))
}
async function databaseSchema(run: Run, emp: Employee, a: { database?: string }): Promise<ToolResult> {
  const ds = findDs(a.database)
  if (!ds) return fail('没有这个库（list_databases 看）')
  return gated(run, emp, { lvl: 'read', title: '', detail: '' }, () => callApi('POST', `/api/data-sources/${ds.id}/schema`))
}
async function savedQuery(run: Run, emp: Employee, a: { action?: string; name?: string; database?: string; sql?: string; id?: string }): Promise<ToolResult> {
  if (a.action === 'list') return ok(JSON.stringify(all<SavedQuery>('savedQueries'), null, 1))
  if (a.action === 'delete') {
    const q = all<SavedQuery>('savedQueries').find((x) => x.id === a.id || x.name === a.name)
    if (!q) return fail('没有这个存好的查询（action=list 看）')
    return gated(run, emp, { lvl: 'write', title: `删掉存好的查询「${q.name}」`, detail: q.sql.slice(0, 300) }, (v) => callApi('DELETE', `/api/saved-queries/${q.id}`, undefined, v))
  }
  const ds = findDs(a.database)
  if (!ds || !a.sql?.trim()) return fail('要 database 和 sql（只读的 SELECT 最好）')
  return gated(run, emp, { lvl: 'write', title: `存一个查询「${a.name ?? '查询'}」`, detail: `${ds.name}：${a.sql.slice(0, 300)}` }, (v) => callApi('POST', '/api/saved-queries', { source: ds.id, name: a.name, sql: a.sql }, v))
}
async function kbDelete(run: Run, emp: Employee, a: { id?: string; title?: string }): Promise<ToolResult> {
  const d = all<KbDoc>('kb').find((x) => x.id === a.id || x.name === a.title)
  if (!d) return fail('没有这份资料（kb_search 看）')
  return gated(run, emp, { lvl: 'write', title: `删掉知识库「${d.name}」`, detail: '所有员工共用的资料，删了就没了' }, (v) => callApi('DELETE', `/api/kb/${d.id}`, undefined, v))
}
async function scheduleRun(run: Run, emp: Employee, a: { name?: string }): Promise<ToolResult> {
  const t = all<Trigger>('triggers').find((x) => x.id === a.name || x.name === a.name)
  if (!t) return fail('没有这个定时 / Webhook 任务（schedule_list 看）')
  return gated(run, emp, { lvl: 'write', title: `现在跑一次「${t.name}」`, detail: '' }, (v) => callApi('POST', `/api/triggers/${t.id}/run`, undefined, v))
}
type NotifyArgs = { action?: string; id?: string; enabled?: boolean; projects?: string[]; type?: string; level?: string; repeatMin?: number; quiet?: any; alarm?: any; fallback?: any; title?: string; body?: string; key?: string; project?: string; status?: string; limit?: number; credential?: string; to?: string; tpl?: string; name?: string }
async function notifyManage(run: Run, emp: Employee, a: NotifyArgs): Promise<ToolResult> {
  const act = a.action || 'list'
  if (act === 'list') {
    const o = hub.overview()
    const nts = all<notify.Notifier>('notifiers')
    const nameOf = (id: string) => nts.find((n) => n.id === id)?.name ?? id
    return ok(JSON.stringify({
      levels: Object.fromEntries(hub.LEVELS.map((l) => [l, { name: hub.LEVEL_ZH[l], app: o.cfg.ways[l].app, channels: o.cfg.ways[l].channels.map(nameOf) }])),
      types: o.types.map((t) => ({ type: t.code, name: t.name, level: t.level, default: t.def, pending: t.pending || undefined })),
      channels: nts.map((n) => ({ ...notify.pub(n), projects: n.projects?.length ? n.projects : '全部项目' })),
      phones: o.devices.map((d) => ({ name: d.name, platform: d.platform, enabled: d.enabled, seen: d.seen ? new Date(d.seen).toLocaleString('zh-CN') : undefined })),
      repeatMin: o.cfg.repeatMin, quiet: o.cfg.quiet, alarm: o.cfg.alarm, fallback: o.cfg.fallback, activeAlarms: o.alarms.length,
      receiveFrom: all<inbox.Channel>('channels').map((c) => ({ ...inbox.pubCh(c), note: '收件箱从这里收' })),
    }, null, 1))
  }
  if (act === 'events') return ok(JSON.stringify(hub.listEvents({ status: a.status, type: a.type, limit: Math.min(100, Number(a.limit) || 30) }).map((e) => ({ id: e.id, at: new Date(e.ts).toLocaleString('zh-CN'), type: e.typeName, level: hub.LEVEL_ZH[e.level], title: e.title, status: e.status, why: hub.reasonText(e.reason) || undefined, results: e.results.map((r) => `${r.name}：${r.ok === undefined ? '发出' : r.ok ? '成功' : `失败 ${r.error ?? ''}`}`) })), null, 1))
  if (act === 'send') {
    if (!a.title?.trim()) return fail('要有标题 title')
    // 员工自己发的最高到「重要」：不能用「严重」吵主人（严重的会追着响）
    const lv = hub.levelOf(a.level) ?? 'normal'
    const level = lv === 'critical' ? 'high' : lv
    const ws = a.project ? all<Workspace>('workspaces').find((w) => w.id === a.project || w.name === a.project) : emp.workspace ? get<Workspace>('workspaces', emp.workspace) : undefined
    const e = hub.notify({ type: 'emp.notify', level, key: a.key ? `emp:${emp.id}:${a.key}` : undefined, title: `${emp.name}：${a.title.trim().slice(0, 120)}`, body: a.body, route: `chat/${sessionFor(emp.id).id}`, project: ws?.id })
    return ok(e.status === 'skipped' ? `没发：${hub.reasonText(e.reason)}` : `已提醒主人（${hub.LEVEL_ZH[e.level]}${lv === 'critical' ? '，员工发的最高到重要' : ''}）`)
  }
  if (act === 'add_sms') {
    const c = findCred(a.credential)
    if (!c || !sms.isSms(c)) return fail('选一个短信凭证（list_credentials 看；没有就 request_credential group=短信）')
    if (!String(a.to ?? '').trim()) return fail('发给谁：to = 手机号')
    return gated(run, emp, { lvl: 'write', title: `加一个短信提醒渠道：${String(a.to)}`, detail: `用「${c.name}」${a.tpl ? `、模板 ${a.tpl}` : ''}发；默认只接「严重」（每条短信要钱）` }, (v) => callApi('POST', '/api/notifiers', { kind: 'sms', cred: c.id, to: a.to, tpl: a.tpl, name: a.name || `短信 · ${c.name}` }, v))
  }
  if (act === 'test' && !a.id) {
    const lv = hub.levelOf(a.level) ?? 'normal'
    return gated(run, emp, { lvl: 'write', title: `发一条「${hub.LEVEL_ZH[lv]}」测试提醒`, detail: '按现在的设置走一遍：App 推送和这个等级勾的渠道' }, (v) => callApi('POST', '/api/notify/test', { level: lv }, v))
  }
  if (act === 'set_level') {
    const t = a.type ? hub.typeOf(a.type) : undefined
    if (!t) return fail('没有这种消息（action=list 看 types）')
    const lv = a.level === 'auto' ? 'auto' : hub.levelOf(a.level)
    if (!lv) return fail('level：critical / high / normal / low / auto')
    const rank = (x: string) => ['low', 'normal', 'high', 'critical'].indexOf(x)
    const lower = lv === 'auto' || t.level === 'auto' || rank(lv) < rank(t.level)
    return gated(run, emp, { lvl: lower ? 'owner' : 'write', title: `「${t.name}」的等级 → ${lv === 'auto' ? '跟随来源' : hub.LEVEL_ZH[lv]}`, detail: `现在：${t.level === 'auto' ? '跟随来源' : hub.LEVEL_ZH[t.level]}` }, (v) => callApi('PUT', `/api/notify/types/${encodeURIComponent(t.code)}`, { level: lv }, v))
  }
  if (act === 'config') {
    const body = Object.fromEntries((['repeatMin', 'quiet', 'alarm', 'fallback'] as const).filter((k) => a[k] !== undefined).map((k) => [k, k === 'repeatMin' ? a[k] : { ...hub.config()[k], ...a[k] }]))
    if (!Object.keys(body).length) return fail('要改什么：repeatMin / quiet / alarm / fallback')
    return gated(run, emp, { lvl: 'owner', title: '改通知设置', detail: JSON.stringify(body) }, (v) => callApi('PUT', '/api/notify', body, v))
  }
  const n = all<notify.Notifier>('notifiers').find((x) => x.id === a.id)
  const ch = n ? undefined : all<inbox.Channel>('channels').find((x) => x.id === a.id)
  if (!n && !ch) return fail('没有这个渠道（action=list 看 id）')
  if (act === 'test') {
    if (!n) return fail('只有「提醒发到哪」的渠道能测试')
    return gated(run, emp, { lvl: 'write', title: `给「${n.name}」发一条测试提醒`, detail: '' }, (v) => callApi('POST', `/api/notifiers/${n.id}/test`, undefined, v))
  }
  if (act !== 'update') return fail('action：list / events / test / update / set_level / config / send / add_sms')
  const projects = n && Array.isArray(a.projects) ? a.projects.map((p) => all<Workspace>('workspaces').find((w) => w.id === p || w.name === p)?.id).filter((x): x is string => !!x) : undefined
  // 关掉提醒 / 只接部分项目 = 主人可能漏掉要他决定的事：主人本人确认
  const fewer = a.enabled === false || (projects !== undefined && projects.length > 0)
  const body = { ...(typeof a.enabled === 'boolean' ? { enabled: a.enabled } : {}), ...(projects !== undefined ? { projects } : {}) }
  if (!Object.keys(body).length) return fail('要改什么：enabled / projects')
  return gated(run, emp, { lvl: fewer ? 'owner' : 'write', title: n ? `改提醒渠道「${n.name}」` : `改收件渠道「${ch!.name}」`, detail: JSON.stringify(body) }, (v) => callApi('PUT', `/api/${n ? 'notifiers' : 'channels'}/${a.id}`, body, v))
}
async function credentialManage(run: Run, emp: Employee, a: { action?: string; credential?: string; name?: string; employee?: string }): Promise<ToolResult> {
  const c = findCred(a.credential)
  if (!c) return fail('没有这个凭证（list_credentials 看你能用的；名字要对）')
  if (a.action === 'rename') {
    if (!a.name?.trim()) return fail('新名字 name')
    return gated(run, emp, { lvl: 'write', title: `凭证改名「${c.name}」→「${a.name}」`, detail: '只改名字，值不动' }, (v) => callApi('PUT', `/api/credentials/${c.id}`, { name: a.name!.trim() }, v))
  }
  if (a.action === 'copy') return gated(run, emp, { lvl: 'write', title: `复制凭证「${c.name}」${a.name?.trim() ? `→「${a.name.trim()}」` : ''}`, detail: `${c.group} · ${c.kind}；值一样，员工授权不带过去（要谁用再给）` }, (v) => callApi('POST', `/api/credentials/${c.id}/copy`, { name: a.name?.trim() || undefined, by: emp.name }, v))
  if (a.action === 'grant' || a.action === 'revoke') {
    const e = a.employee ? findEmpAny(a.employee) : emp
    if (!e) return fail('没有这个员工')
    const has = e.creds?.includes(c.id)
    const creds = a.action === 'grant' ? [...new Set([...(e.creds ?? []), c.id])] : (e.creds ?? []).filter((x) => x !== c.id)
    if ((a.action === 'grant') === !!has) return ok(has ? `「${e.name}」已经能用「${c.name}」` : `「${e.name}」本来就不能用「${c.name}」`)
    return gated(run, emp, { lvl: a.action === 'grant' ? 'owner' : 'write', title: a.action === 'grant' ? `让「${e.name}」能用凭证「${c.name}」` : `不让「${e.name}」再用凭证「${c.name}」`, detail: `${c.group} · ${c.kind}（值员工看不到，只是能用）` }, (v) => callApi('PUT', `/api/employees/${e.id}`, { creds }, v))
  }
  if (a.action === 'delete') return gated(run, emp, { lvl: 'owner', title: `删掉凭证「${c.name}」`, detail: `${c.group} · ${c.kind}；用它的服务器 / 库 / 仓库会连不上${c.meta?.derived === 'db' ? `；库里的账号 ${c.user} 一起删掉（库和数据不动）` : c.meta?.derived === 'ssh' ? '；目标机上的公钥一起摘掉' : c.meta?.derived === 'deploy' ? '；仓库上的部署密钥一起摘掉' : ''}` }, (v) => callApi('DELETE', `/api/credentials/${c.id}${['db', 'ssh', 'deploy'].includes(c.meta?.derived ?? '') ? '?cleanup=1' : ''}`, undefined, v))
  return fail('action：rename / copy / grant / revoke / delete（要新的凭证用 request_credential）')
}
function auditSearch(a: { q?: string; who?: string; limit?: number }): ToolResult {
  const q = String(a.q ?? '').trim().toLowerCase()
  const list = listAudit(1000).filter((x: any) => (!q || JSON.stringify(x).toLowerCase().includes(q)) && (!a.who || x.via === a.who || x.who === a.who))
  return ok(JSON.stringify(list.slice(0, Math.min(200, Number(a.limit) || 50)), null, 1))
}
async function budgetSet(run: Run, emp: Employee, a: { employee?: string; workspace?: string; usd?: number }): Promise<ToolResult> {
  const usd = Math.max(0, Number(a.usd) || 0)
  if (a.workspace) return fail('项目没有预算了（2026-11-28 去掉的）：要限就给员工设，或者设全局预算（settings_set budget）')
  const e = a.employee ? findEmpAny(a.employee) : emp
  if (!e) return fail('没有这个员工')
  const raise = !usd || !e.budget || usd > e.budget
  return gated(run, emp, { lvl: raise ? 'owner' : 'write', title: `「${e.name}」每月预算 → ${usd ? `$${usd}` : '不限'}`, detail: `现在：${e.budget ? `$${e.budget}` : '不限'}` }, (v) => callApi('PUT', `/api/employees/${e.id}`, { budget: usd }, v))
}
// 系统设置：外观、常用语、每轮小结这些直接改（审核方式规则照旧）；生产保护、全局预算、主人的习惯（员工的规矩）只能主人本人确认
const SETTING_KEYS = ['runSummary', 'prodProtect', 'theme', 'themeLight', 'themeDark', 'lang', 'notify', 'budget', 'budgetStop', 'fallback', 'phrases', 'habits'] as const
async function settingsSet(run: Run, emp: Employee, a: Record<string, unknown>): Promise<ToolResult> {
  const cur: Record<string, unknown> = { runSummary: true, prodProtect: true, budget: 0, budgetStop: false, ...kvGet<Record<string, unknown>>('settings', {}) }
  const body = Object.fromEntries(SETTING_KEYS.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]))
  if (!Object.keys(body).length) return fail(`要改什么：${SETTING_KEYS.join(' / ')}`)
  const loosen = body.prodProtect === false || body.budgetStop === false || body.habits !== undefined || (body.budget !== undefined && (!Number(body.budget) || Number(body.budget) > Number(cur.budget || 0)))
  return gated(run, emp, { lvl: loosen ? 'owner' : 'write', title: '改系统设置', detail: Object.entries(body).map(([k, v]) => `${k}：${JSON.stringify(cur[k])} → ${JSON.stringify(v)}`).join('\n').slice(0, 1500) }, (v) => callApi('PUT', '/api/settings', body, v))
}
async function workspaceUpdate(run: Run, emp: Employee, a: { workspace?: string; name?: string; preview?: string; group?: string; author?: string }): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目')
  if (w.id !== emp.workspace && !emp.canManage) return fail('只能改自己的项目')
  const body = { ...(a.name ? { name: a.name } : {}), ...(a.preview !== undefined ? { preview: a.preview } : {}), ...(a.group !== undefined ? { group: a.group } : {}), ...(a.author !== undefined ? { author: String(a.author).trim() || null } : {}) }
  if (!Object.keys(body).length) return fail('要改什么：name / preview / group / author（项目一定自动同步，不是设置；编译用 build_set，发布目标用 release_target_set）')
  return gated(run, emp, { lvl: 'write', title: `改项目「${w.name}」`, detail: JSON.stringify(body) }, (v) => callApi('PUT', `/api/workspaces/${w.id}`, body, v))
}
/** 项目分组（wsgroups.ts）：看直接给；改的是显示用的名字，按审核方式（write）；动别的项目要能管理项目的员工 */
async function projectGroup(run: Run, emp: Employee, a: { action?: string; projects?: string[]; group?: string; from?: string; to?: string }): Promise<ToolResult> {
  const act = String(a.action ?? 'list')
  if (act === 'list') { const r = await callApi('GET', '/api/workspace-groups'); return r.ok ? ok(JSON.stringify(r.data, null, 1)) : fail(r.msg) }
  if (act === 'set') {
    const ws = (a.projects ?? []).map((x) => findWs(String(x)))
    const miss = (a.projects ?? []).filter((_, i) => !ws[i])
    if (!ws.length) return fail('projects：要放哪些项目（编号或名字）')
    if (miss.length) return fail(`没有这些项目：${miss.join('、')}（project_group list 看有哪些）`)
    if (!emp.canManage && ws.some((w) => w!.id !== emp.workspace)) return fail('只能给自己的项目设分组；要动别的项目，让能管理项目的员工做')
    const g = String(a.group ?? '').trim()
    return gated(run, emp, { lvl: 'write', title: g ? `把 ${ws.map((w) => w!.name).join('、')} 放进分组「${g}」` : `把 ${ws.map((w) => w!.name).join('、')} 移出分组`, detail: '只是项目列表里怎么归类，不动代码和服务器' },
      (v) => callApi('POST', '/api/workspace-groups/set', { projects: ws.map((w) => w!.id), group: g }, v))
  }
  if (!emp.canManage) return fail('改分组名 / 自动分组会动所有项目：让能管理项目的员工做')
  if (act === 'rename') {
    if (!a.from) return fail('from：要改哪个分组')
    const to = String(a.to ?? '').trim()
    return gated(run, emp, { lvl: 'write', title: to ? `分组「${a.from}」改名为「${to}」` : `解散分组「${a.from}」`, detail: to ? '组里的项目跟着换；改成已有的名字就是合并' : '组里的项目变成不分组' },
      (v) => callApi('POST', '/api/workspace-groups/rename', { from: a.from, to }, v))
  }
  if (act === 'auto') {
    const r = await callApi('GET', '/api/workspace-groups')
    if (!r.ok) return fail(r.msg)
    const sug = (r.data as any).suggest as { group: string; projects: { name: string }[] }[]
    if (!sug.length) return ok('没有能自动分的：还没分组的项目里，没有同一个仓库所属有 2 个以上的')
    return gated(run, emp, { lvl: 'write', title: '按仓库所属给项目自动分组', detail: sug.map((g) => `${g.group}：${g.projects.map((p) => p.name).join('、')}`).join('；') },
      (v) => callApi('POST', '/api/workspace-groups/auto', {}, v))
  }
  return fail('action：list / set / rename / auto')
}
/** 待处理（issues.ts）：默认自己的项目、还开着的 */
function issueList(emp: Employee, a: { workspace?: string; status?: string; kind?: string }): ToolResult {
  const k = String(a.workspace ?? '').trim()
  const w = k === 'all' ? undefined : findWs(k || emp.workspace)
  if (k && k !== 'all' && !w) return fail('没有这个项目')
  const st = String(a.status ?? 'open')
  const rows = issues.list({ workspace: w?.id, kind: a.kind, status: ['open', 'all'].includes(st) ? undefined : st })
    .filter((i) => st !== 'open' || ['new', 'checking', 'fixing', 'later'].includes(i.status))
  return ok(rows.length ? JSON.stringify(rows.slice(0, 80).map(issues.summary), null, 1) : '没有')
}
/** 记一条 / 好几条待处理：项目默认是自己的 */
function issueReport(emp: Employee, a: any): ToolResult {
  const base = { server: a.server, workspace: a.workspace || (a.server && !a.kind ? undefined : emp.workspace) }
  const list: any[] = Array.isArray(a.items) && a.items.length ? a.items.slice(0, 100).map((x: any) => ({ ...base, ...x })) : [{ ...a, ...base }]
  const out: string[] = []
  for (const x of list) {
    try {
      const r = issues.report(emp, x)
      out.push(r.isNew ? `记下了 ${r.issue.id}：${r.issue.title}${r.issue.severity === 'high' && (r.issue.kind ?? 'prod') === 'prod' ? '（已发卡片给主人）' : ''}` : `已经有了 ${r.issue.id}：${r.issue.title}（次数 ${r.issue.count}${r.issue.status === 'ignored' && !r.issue.ignoreUntil ? '，主人说过不用修' : ''}）`)
    } catch (e) { out.push(`没记上「${x.title ?? ''}」：${(e as Error).message}`) }
  }
  return ok(`${out.join('\n')}\n主人在会话右下角「待处理」里看、处理。`)
}
async function aiStatus(): Promise<ToolResult> {
  const r = await callApi('GET', '/api/ai')
  if (!r.ok) return fail(r.msg)
  const d = r.data
  const w = (x?: { used: number; resetsAt?: number }) => (x ? { usedPercent: x.used, leftPercent: Math.max(0, 100 - x.used), resetsAt: x.resetsAt ? new Date(x.resetsAt).toLocaleString('zh-CN') : undefined } : undefined)
  const acc = (l?: any[]) => (l ?? []).map((x) => ({ name: x.name, isDefault: x.isDefault, subscription: x.sub, limitedUntil: x.limitedUntil || undefined, plan: x.plan || undefined,
    ...(x.quota ? { fiveHour: w(x.quota.five), week: w(x.quota.week), quotaUpdated: x.quota.at ? new Date(x.quota.at).toLocaleString('zh-CN') : undefined, quotaError: x.quota.err } : {}) }))
  return ok(JSON.stringify({ installed: Object.fromEntries(runner.EXEC_KINDS.map((k) => [k, (d as any)[k]])), accounts: Object.fromEntries(runner.EXEC_KINDS.map((k) => [k, acc((d as any)[`${k}Accounts`])])), note: '加账号 / 登录要主人在「应用 → AI 执行器」里做（令牌员工拿不到）' }, null, 1))
}
async function aiInstall(run: Run, emp: Employee, a: { executor?: string; server?: string }): Promise<ToolResult> {
  const name = runner.EXEC_NAMES[runner.kindOf(String(a.executor ?? ''))]
  const sv = a.server ? findSv(a.server) : undefined
  if (a.server && !sv) return fail('没有这台服务器')
  return gated(run, emp, { lvl: 'write', title: sv ? `在「${sv.name}」上装 ${name}` : `在 Opero 这台上装 ${name}`, detail: '以 AI 用户用 npm / 官方脚本装，不动系统' }, (v) => callApi('POST', '/api/ai/install', { executor: a.executor, host: sv?.id }, v))
}
/** 网络出口（egress.ts）：看 / 测直接做；改按审核方式；许连内网要主人本人 */
async function egressManage(run: Run, emp: Employee, a: { action?: string; host?: string; via?: string; port?: number; lan?: boolean; note?: string; force?: boolean }): Promise<ToolResult> {
  const srv = (v?: string) => { const x = String(v ?? '').trim(); if (!x || x === 'direct' || x === '直连') return x ? 'direct' : ''; return all<Server>('servers').find((s) => s.id === x || s.name === x)?.id ?? x }
  const name = (id: string) => (id === 'direct' ? '直连' : get<Server>('servers', id)?.name ?? id)
  if (a.action === 'list') {
    const r = await callApi('GET', '/api/egress')
    if (!r.ok) return fail(r.msg)
    const d = r.data as { rules: any[]; failures: any[] }
    return ok(JSON.stringify({ rules: d.rules.map((x) => ({ id: x.id, host: x.host, via: name(x.via), lan: !!x.lan, note: x.note, lastTest: x.test })), recentFailures: d.failures, agents: all<Server>('servers').filter((s) => s.via === 'agent').map((s) => ({ name: s.name, id: s.id, online: agents.agentOnline(s), version: s.agentVersion })) }, null, 1))
  }
  if (a.action === 'test') {
    const r = await callApi('POST', '/api/egress/test', { host: a.host, port: a.port, via: srv(a.via) || undefined, lan: a.lan })
    return r.ok ? ok(JSON.stringify(r.data, null, 1)) : fail(r.msg)
  }
  if (a.action === 'set') {
    const via = srv(a.via)
    if (!via) return fail('via：经哪台出去（装了 Agent 的服务器名字），或 direct')
    const title = `网络出口：${a.host} 经「${name(via)}」出去${a.lan ? '（允许内网地址）' : ''}`
    return gated(run, emp, { lvl: a.lan ? 'owner' : 'write', title, detail: a.note ?? '' }, async (v) => {
      const r = await callApi('POST', '/api/egress', { host: a.host, port: a.port, via, lan: a.lan, note: a.note, force: a.force, by: emp.name }, v)
      if (r.ok && r.data?.saved === false) return { ok: false as const, msg: `经「${name(via)}」也连不上，没存：${JSON.stringify(r.data.test)}（确定要存就加 force=true）` }
      return r
    })
  }
  if (a.action === 'delete') {
    const t = String(a.host ?? '').trim().toLowerCase()
    const x = egress.rules().find((r) => r.id === t || r.host === t)
    if (!x) return fail(`没有 ${a.host} 这条规则`)
    return gated(run, emp, { lvl: 'write', title: `删网络出口规则 ${x.host}`, detail: `删了以后 ${x.host} 直连` }, (v) => callApi('DELETE', `/api/egress/${x.id}`, { by: emp.name }, v))
  }
  return fail('action：list / test / set / delete')
}

async function domainManage(run: Run, emp: Employee, a: { action?: string; domain?: string; provider?: string; credential?: string }): Promise<ToolResult> {
  if (a.action === 'add') {
    const c = findCred(a.credential)
    if (!c) return fail('要一个 DNS 凭证（Cloudflare 的 API 令牌 / 阿里云 AccessKey）；没有就 request_credential')
    return gated(run, emp, { lvl: 'write', title: `登记域名 ${a.domain}`, detail: `${a.provider === 'aliyun' ? '阿里云' : 'Cloudflare'} · 用凭证「${c.name}」；登记后还要主人在员工资料里开改解析的权限` }, (v) => callApi('POST', '/api/domains', { domain: a.domain, provider: a.provider, cred: c.id }, v))
  }
  if (a.action === 'remove') {
    const d = all<dns.Domain>('domains').find((x) => x.domain === String(a.domain ?? '').toLowerCase() || x.id === a.domain)
    if (!d) return fail('没登记这个域名')
    return gated(run, emp, { lvl: 'owner', title: `从 Opero 去掉域名 ${d.domain}`, detail: '只是 Opero 不再管它，解析记录不动' }, (v) => callApi('DELETE', `/api/domains/${d.id}`, undefined, v))
  }
  return fail('action：add / remove（改解析记录用 dns_set / dns_delete）')
}

// ---------- DNS（dns.ts）：只能改主人开给它的域名；审核方式不是「自动」就先确认 ----------
const myDomains = (emp: Employee) => all<dns.Domain>('domains').filter((d) => (emp.dns ?? []).includes(d.id))
function grantedDomain(emp: Employee, name: string): dns.Domain | string {
  const d = all<dns.Domain>('domains').find((x) => x.domain === name.trim().replace(/\.$/, '').toLowerCase())
  if (!d) return `没有登记域名 ${name}（主人在「应用 → 域名」里登记）`
  if (!(emp.dns ?? []).includes(d.id)) return `主人没给你改 ${d.domain} 的权限（员工资料里开）`
  return d
}
async function dnsList(emp: Employee, a: { domain?: string }): Promise<ToolResult> {
  if (!a.domain) return ok(JSON.stringify(myDomains(emp).map((d) => ({ domain: d.domain, provider: d.provider })), null, 1))
  const d = grantedDomain(emp, a.domain)
  if (typeof d === 'string') return fail(d)
  try { return ok(JSON.stringify(await dns.list(d), null, 1)) } catch (e) { return fail((e as Error).message) }
}
async function dnsSet(run: Run, emp: Employee, a: any): Promise<ToolResult> {
  const d = grantedDomain(emp, String(a.domain ?? ''))
  if (typeof d === 'string') return fail(d)
  const r = { rr: String(a.rr ?? '').trim(), type: String(a.type ?? '').toUpperCase(), value: String(a.value ?? '').trim(), ttl: a.ttl ? Number(a.ttl) : undefined, priority: a.priority ? Number(a.priority) : undefined }
  const bad = dns.check(r)
  if (bad) return fail(bad)
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  if (emp.approval !== 'auto') {
    const yes = await confirmCard(run, emp, { title: `改解析 ${r.rr === '@' ? '' : r.rr + '.'}${d.domain}`, detail: `${r.type} ${r.value}${r.ttl ? ` TTL ${r.ttl}` : ''}`, why: String(a.why ?? '') })
    if (!yes) return fail('主人没同意')
  }
  try {
    const x = await dns.set(d, r)
    audit({ via: emp.name, action: 'dns.set', target: `${r.rr}.${d.domain} ${r.type}：${x.before ? x.before.value + ' → ' : ''}${r.value}`, level: '危险', result: '成功', how: String(a.why ?? '').slice(0, 80) })
    return ok(`${x.before ? `已改（原来是 ${x.before.value}）` : '已加'}：${r.rr} ${r.type} ${r.value}。用 dig 确认一下生效了没`)
  } catch (e) { return fail((e as Error).message) }
}
async function dnsDelete(run: Run, emp: Employee, a: any): Promise<ToolResult> {
  const d = grantedDomain(emp, String(a.domain ?? ''))
  if (typeof d === 'string') return fail(d)
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  if (emp.approval !== 'auto') {
    const yes = await confirmCard(run, emp, { title: `删解析记录（${d.domain}）`, detail: `记录 id ${a.id}`, why: String(a.why ?? ''), danger: true })
    if (!yes) return fail('主人没同意')
  }
  try {
    const old = await dns.remove(d, String(a.id ?? ''))
    audit({ via: emp.name, action: 'dns.delete', target: `${old?.rr}.${d.domain} ${old?.type} ${old?.value}`, level: '危险', result: '成功', how: String(a.why ?? '').slice(0, 80) })
    return ok(`已删：${old?.rr} ${old?.type} ${old?.value}`)
  } catch (e) { return fail((e as Error).message) }
}

// ---------- 合并请求（prs.ts） ----------
async function prCreate(emp: Employee, a: { title?: string; body?: string; workspace?: string; target?: string }): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目')
  const cur = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { host: w.server, cwd: w.dir })).out.trim()
  const target = String(a.target || w.branch || '').trim()
  if (!cur || cur === 'HEAD') return fail('现在不在任何分支上')
  if (!target) return fail('不知道合到哪个分支：给 target')
  if (cur === target) return fail(`你现在就在 ${target} 上：合并请求要从你自己的分支提（主人在你的档案里打开「在自己的分支上改」）`)
  const pushed = await syncWorkspace(w, { rebase: false, push: true })
  if (/推送失败/.test(pushed)) return fail(`推送分支失败：${pushed}`)
  try {
    const pr = await prs.create(w, { source: cur, target, title: String(a.title ?? '').slice(0, 200) || `${emp.name} 的改动`, body: String(a.body ?? '') })
    const mine = kvGet<Record<string, prs.PrRef[]>>('prs', {})
    mine[emp.id] = [pr, ...(mine[emp.id] ?? [])].slice(0, 20)
    kvSet('prs', mine)
    empSays(emp.id, { kind: 'card', card: prCard(pr, { state: 'open', conflict: false, url: pr.url, title: pr.title }) }, `合并请求：${pr.title}`)
    audit({ via: emp.name, action: 'pr.create', target: `${w.name} ${cur} → ${target}`, level: '写', result: '成功', how: pr.url })
    return ok(`已提合并请求 ${pr.url}`)
  } catch (e) { return fail(`建合并请求失败：${(e as Error).message}`) }
}
export function prCard(pr: prs.PrRef, st: prs.PrState): Card {
  const tag = st.state === 'merged' ? '已合并' : st.state === 'closed' ? '已关闭' : st.conflict ? '有冲突' : st.state === 'open' ? '待合并' : '状态不明'
  return {
    id: uid('c'), type: 'generic', v: 1, state: 'open', level: st.conflict ? 'warn' : 'info',
    data: { title: `合并请求：${st.title || pr.title}`, tag, url: st.url || pr.url, pr, rows: [['分支', `${pr.source} → ${pr.target}`], ['平台', pr.provider], ['编号', pr.id]] },
    actions: [{ id: 'refresh', label: '刷新状态', style: 'default' }],
  }
}
async function prStatus(emp: Employee, a: { id?: string }): Promise<ToolResult> {
  const list = (kvGet<Record<string, prs.PrRef[]>>('prs', {})[emp.id] ?? []).filter((x) => !a.id || x.id === String(a.id))
  if (!list.length) return fail('没有你提过的合并请求')
  const out = await Promise.all(list.slice(0, 5).map(async (pr) => ({ id: pr.id, branch: `${pr.source} → ${pr.target}`, ...(await prs.status(pr)) })))
  return ok(JSON.stringify(out, null, 1))
}

// ---------- 发布（releases.ts） ----------
const findWs = (k: string) => all<Workspace>('workspaces').find((x) => x.id === k || x.name === k)

// ---------- 编译 / 流水线（员工自己配、自己试，发生产照旧问主人） ----------
async function buildTool(name: string, emp: Employee, a: any): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目（不填就是你自己的项目）')
  const list = build.buildsOf(w)
  const key = a.component === undefined ? '' : String(a.component).trim()
  const b = build.findBuild(w, key || undefined)
  const names = list.map((x) => `「${x.name}」`).join('、')
  if (name === 'build_info') {
    if (!list.length) return ok(`「${w.name}」还没有编译组件（接入时会自动配一个；也可以用 build_set 加，比如 component=网页 / 安卓）。`)
    const info = (x: build.BuildComp) => {
      const last = buildjobs.lastOf(w.id, x.id)
      return {
        component: x.name, id: x.id, kind: x.kind, where: build.whereOf(x), summary: build.providerName(x),
        pipeline: { tool: x.provider, ready: build.pipelineReady(x), error: x.pipelineError, yunxiao: x.yunxiao && { org: x.yunxiao.org, pipelineId: x.yunxiao.pipelineId, connection: x.yunxiao.connection || '自动（令牌本人的优先）', usedConnection: x.yunxiao.conn?.name }, github: x.github, jenkins: x.jenkins && { job: x.jenkins.job } },
        cmd: x.cmd, subdir: x.subdir, versionFile: x.versionFile, service: x.service, artifact: build.fileOf(x),
        usedBy: (w.deploys ?? []).filter((d) => d.build === x.id || (!d.build && list.length === 1)).map((d) => d.name),
        lastTry: last && { status: last.status, mode: last.mode, version: last.version, files: last.files, error: last.error, at: new Date(last.at).toLocaleString('zh-CN') },
        ...(b || list.length === 1 ? { script: build.script(x, build.codeOf(w, x)).slice(0, 6000) } : {}),
      }
    }
    if (key && !b) return fail(`「${w.name}」没有叫「${key}」的编译组件（有：${names}）`)
    return ok(JSON.stringify({
      project: w.name, repo: w.repo, branch: w.branch,
      signingCerts: myCerts(emp).map((c) => ({ name: c.name, type: CERT_TYPES[certType(c.id)], androidSign: certType(c.id) === 'android' })),
      contract: '一个项目可以有好几个编译组件（网页、安卓、后台…），各自的模板、命令、在哪编、流水线；发布目标选发哪个组件。编译脚本把要发的东西放进 out/（node / go 模板会打成 <名字>-<版本>.tgz，包里带 deploy.sh）；Opero 补 SHA256SUMS / VERSION / COMMIT。部署时 Agent 以 root 跑包里的 deploy.sh，OPERO_DIR（= KL_DIR）是部署目录。本地编和流水线跑同一个脚本。',
      components: (b ? [b] : list).map(info),
    }, null, 1))
  }
  if (name === 'build_set') {
    const s = (v: unknown, n = 200) => (v === undefined ? undefined : String(v).trim().slice(0, n))
    // 改哪个：给了 component 找得到就改它，找不到就新加一个叫这个名字的；没给且只有一个就改那个
    if (!key && list.length > 1) return fail(`「${w.name}」有好几个编译组件（${names}）：用 component 说改哪个；要新加就给一个新名字`)
    if (a.remove) {
      if (!b) return fail(`没有这个编译组件（有：${names}）`)
      const users = (w.deploys ?? []).filter((d) => d.build === b.id)
      if (users.length) return fail(`发布目标 ${users.map((d) => `「${d.name}」`).join('、')} 还在发它：先用 release_target_set 给它们换组件`)
      const cur = { ...w, builds: list.filter((x) => x.id !== b.id) }
      put('workspaces', cur); emit({ t: 'put', coll: 'workspaces', item: cur })
      audit({ via: emp.name, action: 'build.remove', target: `${w.name} · ${b.name}`, level: '写', result: '成功', how: '员工' })
      return ok(`已删掉编译组件「${b.name}」`)
    }
    const isNew = !b
    const compName = (s(a.name, 40) || (isNew ? key : b!.name) || '主程序')!
    if (list.some((x) => x.name === compName && x.id !== b?.id)) return fail(`已经有叫「${compName}」的编译组件了`)
    const next: build.BuildComp = { ...(b ?? { id: build.newBuildId(w, compName), name: compName, kind: 'custom', provider: 'local', where: 'auto' }), name: compName }
    if (a.kind) next.kind = a.kind
    if (a.where) next.where = a.where
    if (a.debug && typeof a.debug === 'object') {
      const t = ['unity', 'cocos', 'gradle', 'xcode'].includes(a.debug.tool) ? a.debug.tool : next.debug?.tool
      if (!t) return fail('debug.tool：unity / cocos / gradle / xcode')
      next.debug = { ...next.debug, tool: t, ...Object.fromEntries(['machine', 'method', 'buildOpts', 'task', 'dir', 'out', 'scheme', 'xcproject', 'configuration', 'exportMethod'].filter((k) => a.debug[k] !== undefined).map((k) => [k, s(a.debug[k], 500)])), ...(a.debug.timeoutMin ? { timeoutMin: Math.max(5, Math.min(600, Math.round(Number(a.debug.timeoutMin)))) } : {}), ...(a.debug.simulator !== undefined ? { simulator: !!a.debug.simulator || undefined } : {}) }
    }
    if (next.where === 'debug' && !next.debug?.tool) return fail('where=debug 要给 debug.tool（unity / cocos / gradle / xcode）')
    if (next.where === 'debug' && next.debug?.tool === 'xcode' && !next.debug.scheme) return fail('Xcode 要给 debug.scheme')
    if (next.where === 'debug' && next.debug?.tool === 'unity' && !next.debug.method) return fail('Unity 要给 debug.method（项目里的 Editor 编译方法，比如 BuildScript.BuildAndroid；没有就先写一个进项目）')
    if (a.cmd !== undefined) next.cmd = s(a.cmd, 8000)
    if (a.subdir !== undefined) next.subdir = s(a.subdir, 100)
    if (a.versionFile !== undefined) next.versionFile = s(a.versionFile)
    if (a.service !== undefined) next.service = s(a.service, 80)?.replace(/[^A-Za-z0-9@._-]/g, '')
    if (a.provider) {
      const cred = a.credential ? all<Credential>('credentials').find((c) => c.id === a.credential || c.name === a.credential) : undefined
      if (a.credential && !cred) return fail(`没有叫「${a.credential}」的凭证（setup_info 看）`)
      const pick = (kind: string) => cred ?? all<Credential>('credentials').find((c) => c.kind === kind && c.aiAllowed && emp.creds?.includes(c.id))
      if (a.provider === 'yunxiao') {
        if (!build.codeupRepo(w.repo)) return fail('云效流水线要用 Codeup 仓库')
        const c = pick('Codeup')
        if (!c) return fail('没有能用的 Codeup 凭证：request_credential group=代码仓库 kind=Codeup（要「流水线」读写）')
        const blocked = credBlock(emp, c.id, '云效流水线'); if (blocked) return fail(blocked)
        next.yunxiao = { ...(next.provider === 'yunxiao' ? next.yunxiao : {}), cred: c.id }
      } else if (a.provider === 'jenkins') {
        const c = pick('Jenkins')
        if (!c) return fail('没有能用的 Jenkins 凭证：request_credential group=其它 kind=Jenkins')
        const blocked = credBlock(emp, c.id, 'Jenkins'); if (blocked) return fail(blocked)
        next.jenkins = { ...(next.provider === 'jenkins' ? next.jenkins : {}), cred: c.id, ...(a.job ? { job: s(a.job, 80)!.replace(/[^\w.-]/g, '-') } : {}) }
      } else if ((a.provider === 'github' || a.provider === 'gitlab') && !w.credential) return fail('项目没配仓库令牌：request_credential group=代码仓库')
      next.provider = a.provider
      if (a.provider === 'local') next.where = 'local'
    }
    // 云效服务连接：指定用哪条（编号或名字；"" = 不指定，生成时先挑令牌本人的再挨个试）
    if (a.connection !== undefined) {
      if (next.provider !== 'yunxiao' || !next.yunxiao) return fail('connection 只对云效流水线有用（provider=yunxiao）')
      next.yunxiao = { ...next.yunxiao, connection: s(a.connection, 80) || undefined }
    }
    if (next.kind === 'custom' && !next.cmd) return fail('custom 模板要给 cmd（在仓库根目录跑、把要发的东西放进 out/ 的命令）')
    if (next.where === 'pipeline' && next.provider === 'local') return fail('这个项目没有流水线工具（云效要 Codeup 仓库 + Codeup 凭证，GitHub 要项目配了令牌），不能设成「总是流水线」')
    const cur = { ...w, builds: isNew ? [...list, next] : list.map((x) => (x.id === next.id ? next : x)) }
    put('workspaces', cur); emit({ t: 'put', coll: 'workspaces', item: cur })
    audit({ via: emp.name, action: isNew ? 'build.add' : 'build.set', target: `${w.name} · ${next.name} · ${build.providerName(next)}`, level: '写', result: '成功', how: '员工' })
    return ok(`${isNew ? '已加编译组件' : '已改编译组件'}「${next.name}」：${build.providerName(next)}，模板 ${next.kind}。改了脚本相关的设置要再 build_generate（component=${next.name}）更新流水线${isNew && (w.deploys ?? []).length ? '；发布目标要发它就用 release_target_set 的 build 选上' : ''}。`)
  }
  if (!list.length) return fail('还没有编译组件：先 build_set')
  if (!b) return fail(key ? `没有叫「${key}」的编译组件（有：${names}）` : `「${w.name}」有好几个编译组件（${names}）：用 component 说是哪个`)
  if (name === 'build_generate') {
    if (b.provider === 'local') return fail('这个组件没有流水线工具：云效要 Codeup 仓库 + 主人的 Codeup 凭证；GitHub / GitLab 要项目配了令牌；Jenkins 要主人在编译设置里选。没有就只能本地编')
    try {
      const next = await build.generate(w, b)
      const cur0 = get<Workspace>('workspaces', w.id)!
      const cur = { ...cur0, builds: build.buildsOf(cur0).map((x) => (x.id === b.id ? { ...next, pipelineError: undefined } : x)) }
      put('workspaces', cur); emit({ t: 'put', coll: 'workspaces', item: cur })
      audit({ via: emp.name, action: 'build.generate', target: `${w.name} · ${b.name} · ${build.providerName(next)}`, level: '写', result: '成功', how: '员工' })
      return ok(`「${b.name}」的流水线已建好 / 更新（${build.providerName(next)}${next.yunxiao?.pipelineId ? ` · 云效流水线 ${next.yunxiao.pipelineId}` : ''}）。用 build_try 试编一次。`)
    } catch (e) { return fail(`没建成：${(e as Error).message}`) }
  }
  if (name === 'build_try') {
    try { const j = buildjobs.start(w, b, emp.name); return ok(`开始试编译「${b.name}」（${j.id}）：编远端最新提交，只编不发。几分钟后用 build_status 看结果。`) } catch (e) { return fail((e as Error).message) }
  }
  const j = buildjobs.lastOf(w.id, b.id)
  if (!j) return ok(`「${b.name}」还没试编过：build_try`)
  return { text: `「${b.name}」${j.status === 'running' ? '在编…' : j.status === 'ok' ? '编过了' : '没编过'}${j.version ? ` · 版本 ${j.version}` : ''}${j.files?.length ? ` · 产物 ${j.files.join('、')}` : ''}\n\n${j.log.slice(-80).join('\n')}${j.error ? `\n\n错误：${j.error}` : ''}`, isError: j.status === 'fail' }
}
// ---------- 定时任务（触发器）：主人在聊天里说一句，员工建好 ----------
function scheduleList(): ToolResult {
  return ok(JSON.stringify(all<Trigger>('triggers').map((t) => ({ id: t.id, name: t.name, when: t.kind === 'Webhook' ? 'webhook' : t.rule, employee: get<Employee>('employees', t.employee)?.name ?? t.employee, enabled: t.enabled, last: t.last, prompt: t.prompt, ...(t.hookToken ? { webhookPath: `/hook/${t.hookToken}（前面加 Opero 的地址）` } : {}) })), null, 1))
}
function scheduleSet(emp: Employee, a: { id?: string; when?: string; prompt?: string; employee?: string; name?: string; enabled?: boolean; webhook_secret?: string }): ToolResult {
  const old = a.id ? get<Trigger>('triggers', String(a.id)) : undefined
  if (a.id && !old) return fail('没有这个定时任务（schedule_list 看 id）')
  const target = a.employee ? all<Employee>('employees').find((e) => e.id === a.employee || e.name === a.employee) ?? all<Employee>('employees').find((e) => e.role === a.employee) : undefined
  if (a.employee && !target) return fail(`没有叫「${a.employee}」的员工（list_employees 看）`)
  const when = a.when === undefined ? undefined : String(a.when).trim()
  const hook = when !== undefined && /^webhook$/i.test(when)
  if (!old && !String(a.prompt ?? '').trim()) return fail('prompt 要写：每次交给员工的那段话')
  try {
    const t = makeTrigger({ ...(when !== undefined ? { kind: hook ? 'Webhook' : '定时', rule: hook ? '' : when } : {}), employee: target?.id ?? old?.employee ?? emp.id, ...(a.prompt !== undefined ? { prompt: a.prompt } : {}), ...(a.name ? { name: a.name } : {}), ...(a.enabled !== undefined ? { enabled: a.enabled } : {}) }, old)
    // Webhook 签名：generate = 生成一个新密钥（只这次告诉你，去对方那边填上）；none = 不要签名
    let secretNote = ''
    if (a.webhook_secret !== undefined && t.kind === 'Webhook') {
      if (/^(none|off|)$/i.test(String(a.webhook_secret).trim())) { delSecret(`hook-${t.id}`); t.hookSigned = undefined; secretNote = '；不再要求签名' }
      else { const sec = crypto.randomBytes(24).toString('base64url'); setSecret(`hook-${t.id}`, sec); t.hookSigned = true; secretNote = `；要签名了，密钥（只显示这一次，填到对方的 Webhook 设置里：GitHub 填 Secret、GitLab 填 Secret token，别的按 X-Opero-Signature: sha256=HMAC-SHA256(密钥, 请求体)）：${sec}` }
    } else if (old?.hookSigned) t.hookSigned = true
    put('triggers', t); emit({ t: 'put', coll: 'triggers', item: t.hookToken ? { ...t, hookPath: `/hook/${t.hookToken}` } : t })
    audit({ via: emp.name, action: old ? 'trigger.update' : 'trigger.create', target: `${t.name}（${t.rule}）`, level: '写', result: '成功', how: '员工' })
    return ok(`${old ? '已改' : '已建'}「${t.name}」：${t.kind === 'Webhook' ? `有人 POST 到 /hook/${t.hookToken} 时` : t.rule}交给 ${get<Employee>('employees', t.employee)?.name}${t.enabled ? '' : '（停用中）'}${secretNote}`)
  } catch (e) { return fail((e as Error).message) }
}

// ---------- 服务器目录、日志登记（员工自己找、自己登记） ----------
async function serverDirSet(run: Run, emp: Employee, a: { server?: string; path?: string; mode?: string; note?: string; remove?: boolean }): Promise<ToolResult> {
  const sv = findServer(String(a.server ?? ''))
  if (!sv) return fail('没有这台服务器（list_servers 看）')
  const p = String(a.path ?? '').trim().replace(/\/+$/, '')
  const cur = (sv.dirs ?? []).map(({ ok: _o, error: _e, ...d }) => d)
  let next: ServerDir[]
  try {
    next = a.remove ? cur.filter((d) => d.path !== p) : cleanDirs([...cur.filter((d) => d.path !== p), { path: p, mode: a.mode ?? 'read', note: a.note ?? `${emp.name} 登记` }])
  } catch (e) { return fail((e as Error).message) }
  if (!a.remove && a.mode === 'write' && isProtected(sv)) {
    const yes = await confirmCard(run, emp, { title: `让员工能改 ${sv.name} 上的 ${p}`, detail: `登记成「能读写」：AI 用户会拿到这个目录的读写权限（ACL）`, why: String(a.note ?? ''), danger: false })
    if (!yes) return fail('主人没同意')
  }
  await applyDirs(sv, next, (x) => { put('servers', x); emit({ t: 'put', coll: 'servers', item: x }) })
  const got = (get<Server>('servers', sv.id)?.dirs ?? []).find((d) => d.path === p)
  audit({ via: emp.name, action: a.remove ? 'server.dir.remove' : 'server.dir.set', target: `${sv.name} · ${p}${a.remove ? '' : ` · ${a.mode ?? 'read'}`}`, level: '写', result: got?.ok === false ? '失败' : '成功', how: '员工' })
  if (a.remove) return ok(`已去掉 ${sv.name} 上的 ${p}`)
  return got?.ok === false ? fail(`登记了，但开权限没成：${got.error}`) : ok(`已登记 ${sv.name} 上的 ${p}（${a.mode ?? 'read'}）`)
}
async function logWatchTool(run: Run, emp: Employee, a: { workspace?: string; action?: string; on?: boolean; employee?: string; levelRule?: boolean; name?: string; match?: string; level?: string; exclude?: string; rule?: string; text?: string }): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目（不填就是你自己的项目）')
  const lw = logwatch.watchOf(w)
  const put1 = (title: string, body: Record<string, unknown>) => gated(run, emp, { lvl: 'write', title: `项目「${w.name}」日志扫描：${title}`, detail: JSON.stringify(body) }, (v) => callApi('PUT', `/api/workspaces/${w.id}/logwatch`, body, v))
  switch (a.action) {
    case 'show': {
      const svName = (id: string) => get<Server>('servers', id)?.name ?? id
      return ok(JSON.stringify({
        on: lw.on, employee: lw.employee ? get<Employee>('employees', lw.employee)?.name : '（没选）', levelRule: lw.levelRule, ignores: lw.ignores,
        logs: lw.logs.map((l) => { const st = logwatch.stateOf(l.id); return { server: svName(l.server), kind: l.kind, path: l.path, env: l.env, scanned: st?.scanned ? new Date(st.scanned).toLocaleString('zh-CN') : '还没扫', error: st?.error, note: st?.note, hits: st?.hits } }),
        rules: lw.rules,
        suggestions: logwatch.suggest(w).map((x) => ({ server: get<Server>('servers', x.server)?.name ?? x.server, kind: x.kind, path: x.path, env: x.env, from: `发布目标「${x.from}」的${x.why}` })),
        issues: all<Issue>('issues').filter((i) => i.workspace === w.id && i.reporter === 'logwatch').sort((x, y) => y.last - x.last).slice(0, 20).map(issues.summary),
      }, null, 1))
    }
    case 'adopt': {
      // 主人说「监听我们的日志」：把发布目标里知道的日志都加上，没人负责就是你，打开扫描
      const sg = logwatch.suggest(w)
      const logs = [...lw.logs, ...sg.map((x) => ({ id: '', server: x.server, kind: x.kind, path: x.path, env: x.env }))]
      if (!logs.length) return fail('这个项目还没有发到服务器的发布目标，不知道日志在哪：先找到日志位置（server_exec 看部署目录、systemctl、docker ps），用 log_register workspace=… 加')
      const body = { logs, on: true, ...(lw.employee ? {} : { employee: emp.id }) }
      const svName = (id: string) => get<Server>('servers', id)?.name ?? id
      const what = sg.length ? sg.map((x) => `${svName(x.server)} · ${x.kind === 'service' ? `服务 ${x.path}` : x.path}（${x.env}，${x.why}）`).join('\n') : '（发布目标里的都已经加过了）'
      const r = await put1(`监听日志${lw.employee ? '' : '，交给我'}`, body)
      if (r.isError) return r
      const slow = [...new Set(logs.map((l) => get<Server>('servers', l.server)).filter((sv): sv is Server => !!sv && logwatch.modeOf(sv) === 'poll').map((sv) => sv.name))]
      return ok(`已经在扫「${w.name}」的日志（服务器上的 Agent 实时读新增的，2 秒内发现${slow.length ? `；${slow.join('、')} 只用 SSH 接入或 Agent 要升级，每分钟读一次` : ''}），扫到的问题交给${lw.employee ? get<Employee>('employees', lw.employee)?.name ?? '负责的员工' : '你'}。\n加上的：\n${what}\n不在里面的（nginx、别的程序写的）用 log_register workspace=… 再加。`)
    }
    case 'set': {
      const body: Record<string, unknown> = {}
      if (typeof a.on === 'boolean') body.on = a.on
      if (typeof a.levelRule === 'boolean') body.levelRule = a.levelRule
      if (a.employee !== undefined) { const e = findEmpAny(a.employee); if (!e) return fail('没有这个员工'); body.employee = e.id }
      if (!Object.keys(body).length) return fail('要改什么：on / employee / levelRule')
      return put1(Object.keys(body).join('、'), body)
    }
    case 'rule_add': {
      if (!a.match?.trim()) return fail('match：关键词或 /正则/')
      const rule = { name: a.name || a.match, match: a.match, level: a.level ?? 'high', exclude: a.exclude, on: true }
      return put1(`登记「${rule.name}」`, { rules: [...lw.rules, rule] })
    }
    case 'rule_remove': {
      const rest = lw.rules.filter((r) => r.id !== a.rule && r.name !== a.rule)
      if (rest.length === lw.rules.length) return fail('没有这条规则（show 看）')
      return put1(`去掉规则「${a.rule}」`, { rules: rest })
    }
    case 'ignore':
      if (!a.text?.trim()) return fail('text：有这些字的行以后不算问题')
      return put1(`以后不管「${a.text}」`, { ignores: [...lw.ignores, a.text.trim()] })
    case 'scan': {
      const r = await logwatch.scanProject(w)
      return ok(`${r.live ? `${r.live} 条是实时读的（Agent / Opero 自己，扫到马上记）；` : ''}${r.scanned ? `只用 SSH 的 ${r.scanned} 条刚读了一次；` : ''}新问题 ${r.handed} 个，十几秒后交给负责的员工（show 看结果）`)
    }
  }
  return fail('action：show / set / rule_add / rule_remove / ignore / scan')
}
async function logRegister(run: Run, emp: Employee, a: { server?: string; kind?: string; path?: string; note?: string; remove?: boolean; workspace?: string; env?: string }): Promise<ToolResult> {
  const sv = findServer(String(a.server ?? ''))
  if (!sv) return fail('没有这台服务器（list_servers 看）')
  const p = String(a.path ?? '').trim()
  if (a.workspace) {
    const w = findWs(a.workspace)
    if (!w) return fail('没有这个项目')
    const lw = logwatch.watchOf(w)
    const rest = lw.logs.filter((x) => !(x.server === sv.id && x.path === p && x.kind === a.kind))
    if (!a.remove && rest.length === lw.logs.length) {
      const err = logwatch.checkLog({ server: sv.id, kind: a.kind as ProjectLog['kind'], path: p })
      if (err) return fail(err)
    }
    const logs = a.remove ? rest : [...rest, { id: '', server: sv.id, kind: a.kind as ProjectLog['kind'], path: p, env: a.env === '测试' ? '测试' : '生产', ...(a.note ? { note: a.note } : {}) }]
    return gated(run, emp, { lvl: 'write', title: a.remove ? `项目「${w.name}」不再扫 ${sv.name} 的 ${p}` : `项目「${w.name}」扫 ${sv.name} 的日志 ${p}`, detail: a.remove ? '' : `${a.kind} · ${a.env === '测试' ? '测试环境（只记不交）' : '生产'}` }, (v) => callApi('PUT', `/api/workspaces/${w.id}/logwatch`, { logs }, v))
  }
  if (a.kind === 'docker') return fail('docker 容器只能登记到项目（带 workspace）')
  const rest = (sv.logSrc ?? []).filter((x) => !(x.path === p && x.kind === a.kind))
  let logSrc: LogSource[]
  try { logSrc = a.remove ? rest : cleanLogs([...rest, { kind: a.kind, path: p, note: a.note }]) } catch (e) { return fail((e as Error).message) }
  const next = { ...get<Server>('servers', sv.id)!, logSrc }
  put('servers', next); emit({ t: 'put', coll: 'servers', item: next })
  audit({ via: emp.name, action: a.remove ? 'server.log.remove' : 'server.log.set', target: `${sv.name} · ${a.kind} ${p}`, level: '写', result: '成功', how: '员工' })
  return ok(a.remove ? `已去掉 ${sv.name} 的日志 ${p}` : `已登记 ${sv.name} 的日志 ${p}（${a.kind}）；log_scan 不指定就会扫它`)
}

// ---------- 接入：员工自己看现场、自己配，缺 key 才找主人 ----------
async function setupInfo(emp: Employee, a: { workspace?: string }): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目（不填就是你自己的项目）')
  const creds = all<Credential>('credentials')
  const mine = (c: Credential) => c.aiAllowed && !!emp.creds?.includes(c.id)
  const cv = (c: Credential) => ({ name: c.name, group: c.group, kind: c.kind, env: c.env, youCanUse: mine(c), works: c.test?.ok ?? null })
  const repoCred = w.credential ? creds.find((c) => c.id === w.credential) : undefined
  const platform = build.codeupRepo(w.repo) ? 'Codeup（云效）' : /github\.com/i.test(w.repo) ? 'GitHub' : /gitlab/i.test(w.repo) ? 'GitLab' : /gitee\.com/i.test(w.repo) ? 'Gitee' : '其它 / 自建'
  const comps = build.buildsOf(w)
  const existing: Record<string, unknown> = {}
  const missing: string[] = []
  // 已有的流水线：云效（Codeup 凭证）、Jenkins（「其它 → Jenkins」凭证）
  const codeup = build.codeupRepo(w.repo)
  const yxCreds = creds.filter((c) => c.kind === 'Codeup')
  if (codeup) {
    if (!yxCreds.length) missing.push('Codeup 个人访问令牌（要「流水线」读写）：没有它不能建 / 读云效流水线 → request_credential group=代码仓库 kind=Codeup')
    for (const c of yxCreds.filter(mine).slice(0, 2)) {
      try { existing[`云效（${c.name}）`] = await build.yunxiaoPipelines(c.id, comps.find((x) => x.yunxiao?.org)?.yunxiao?.org || codeup.org) } catch (e) { existing[`云效（${c.name}）`] = `读不到：${(e as Error).message.slice(0, 200)}（令牌可能没勾「流水线」权限）` }
    }
  }
  for (const c of creds.filter((x) => x.kind === 'Jenkins' && mine(x)).slice(0, 2)) {
    try { existing[`Jenkins（${c.name}）`] = await pipes.jenkinsJobs(c.id) } catch (e) { existing[`Jenkins（${c.name}）`] = `读不到：${(e as Error).message.slice(0, 200)}` }
  }
  if (!w.credential) missing.push(`项目没配仓库令牌：Opero 不能替你拉 / 推代码、${platform === 'GitHub' ? '不能提交 GitHub Actions 工作流' : '不能建流水线'} → request_credential group=代码仓库 kind=${platform.startsWith('Codeup') ? 'Codeup' : platform.split(' ')[0]}`)
  const notGranted = creds.filter((c) => c.aiAllowed && !mine(c) && ['代码仓库', '其它', '签名证书', '服务器', '短信'].includes(c.group))
  if (notGranted.length) missing.push(`主人有、但没给你开的凭证：${notGranted.map((c) => `${c.name}（${c.group}·${c.kind}）`).join('、')}；要用就请主人在你的档案「能用的凭证」里勾上`)
  const svs = all<Server>('servers')
  if (!(w.deploys ?? []).length) missing.push('还没有发布目标：确定发到哪台、哪个目录后用 release_target_set 建（测试 / 开发环境可以直接建，生产也可以建，发的时候会问主人）')
  return ok(JSON.stringify({
    project: w.name, repo: w.repo, platform, branch: w.branch, codeDir: w.dir, codeServer: get<Server>('servers', w.server ?? '')?.name ?? 'Opero 本机',
    repoToken: repoCred ? { name: repoCred.name, kind: repoCred.kind, works: repoCred.test?.ok ?? null } : null,
    builds: comps.map((x) => ({ component: x.name, summary: build.providerName(x), kind: x.kind, provider: x.provider, pipelineReady: build.pipelineReady(x), pipelineError: x.pipelineError, cmd: x.cmd })),
    releaseTargets: (w.deploys ?? []).map((d) => ({ name: d.name, ...(d.package ? { storesPackage: `${d.package.platform}:${d.package.channel}` } : { servers: releases.serversOf(d).map((id) => get<Server>('servers', id)?.name ?? id), dir: d.dir, command: d.command, health: d.health }), signWith: d.sign ? get<Credential>('credentials', d.sign)?.name : undefined, permission: d.ai ?? 'ask' })),
    // 安装包：每格（端 × 渠道）现在是哪个包；app 项目编出来的包放这里
    packages: packages.list(w.id).map((x) => ({ slot: `${x.platform}:${x.channel}`, file: x.file, version: x.version, signed: x.signed, at: new Date(x.at).toLocaleString('zh-CN') })),
    servers: svs.map((s) => ({ name: s.name, env: s.env, production: isProtected(s), online: s.online, via: s.via ?? 'ssh', deployDirs: (s.dirs ?? []).filter((x) => x.mode === 'deploy').map((x) => x.path) })),
    credentials: creds.filter((c) => ['代码仓库', '其它', '签名证书', '数据库', '服务器', '云账号', '短信'].includes(c.group)).map(cv),
    existingPipelines: existing,
    missing,
    howTo: [
      '看仓库里已有的：.github/workflows、.gitlab-ci.yml、Jenkinsfile、Dockerfile、deploy/、Makefile、*.service、README 里的部署说明——有就照着它配，不要另起一套',
      '平台上已有流水线（existingPipelines）：pipeline_read 读出步骤，把编译命令写进 build_set（custom 的 cmd），部署步骤写进 release_target_set 的 command 或包里的 deploy.sh',
      '都没有：build_set 选模板 → build_generate 建流水线 → build_try 编通 → release_target_set 建目标 → release_publish（生产会问主人）',
      '缺 key 才 request_credential（说清楚要勾哪些权限）；别让主人去网页上自己配编译 / 发布，那是你的活',
      'App（安卓 / iOS / Mac / Windows / Linux）：编出来的安装包放进项目安装包——发布目标用 release_target_set 的 package（比如 android:test，编完签好自动放进去），或者自己 package_upload；每格（端 × 渠道 test / prod）只留最新；给测试同事用 package_share 出下载链接。安卓签名用「签名证书」里的安卓证书（sign_package 或发布目标的签名）；苹果 / Windows 的证书只能在 Mac / Windows 上用',
    ],
  }, null, 1))
}

async function pipelineRead(emp: Employee, a: { tool?: string; id?: string; workspace?: string }): Promise<ToolResult> {
  const id = String(a.id ?? '').trim()
  if (!id) return fail('给流水线 id / 任务名（setup_info 里有）')
  const creds = all<Credential>('credentials').filter((c) => c.aiAllowed && emp.creds?.includes(c.id))
  try {
    if (a.tool === 'jenkins') {
      const c = creds.find((x) => x.kind === 'Jenkins')
      if (!c) return fail('没有给你开的 Jenkins 凭证')
      return ok(scrub(await pipes.jenkinsJobConfig(c.id, id), [getSecret(c.id) ?? '']))
    }
    const w = findWs(String(a.workspace ?? '') || emp.workspace)
    const org = (w && build.buildsOf(w).find((x) => x.yunxiao?.org)?.yunxiao?.org) || build.codeupRepo(w?.repo ?? '')?.org
    const c = creds.find((x) => x.kind === 'Codeup')
    if (!c || !org) return fail('没有给你开的 Codeup 凭证，或者项目不是 Codeup 仓库')
    return ok(await build.yunxiaoPipeline(c.id, org, id))
  } catch (e) { return fail(`读不到：${(e as Error).message}`) }
}

async function releaseTargetSet(run: Run, emp: Employee, a: { workspace?: string; name?: string; env?: string; package?: string; build?: string; servers?: string[]; dir?: string; script?: string; command?: string; health?: string; keep?: number; permission?: string; sign?: string; branches?: string[]; promoteFrom?: string; freeze?: { from: string; to: string; note?: string }[] }): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目')
  if (w.id !== emp.workspace) return fail('只能配自己项目的发布目标')
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  const name = String(a.name ?? '').trim().slice(0, 40)
  if (!name) return fail('发布目标要有名字')
  const old = (w.deploys ?? []).find((d) => d.name === name || d.id === name)
  // 存进安装包（app）：不发服务器
  let pkg = old?.package
  if (a.package !== undefined) {
    const [pp, cc = 'test'] = String(a.package).trim().split(':')
    if (pp === 'none' || !pp) pkg = undefined
    else if (!packages.isPlatform(pp) || !packages.isChannel(cc)) return fail('package 写成「端:渠道」：android / ios / mac / windows / linux 加 test / prod，比如 android:test')
    else pkg = { platform: pp, channel: cc }
  }
  const svs = pkg ? [] : a.servers ? a.servers.map((k) => findServer(String(k))) : releases.serversOf(old ?? ({ servers: [] } as any)).map((id) => get<Server>('servers', id))
  if (!pkg && (!svs.length || svs.some((x) => !x))) return fail(`服务器不对：${(a.servers ?? []).filter((k) => !findServer(String(k))).join('、') || '至少给一台'}（list_servers 看名字）`)
  const dir = a.dir !== undefined ? String(a.dir).trim().replace(/\/+$/, '') : old?.dir
  if (dir && (!/^\/[\w./@+-]+$/.test(dir) || dir.includes('..') || dir.split('/').filter(Boolean).length < 2)) return fail('部署目录要是绝对路径，至少两层（比如 /srv/app）')
  const health = a.health !== undefined ? String(a.health).trim() : old?.health
  if (health && !/^https?:\/\/\S+$/.test(health)) return fail('检查地址要以 http:// 或 https:// 开头')
  // 发哪个编译组件
  const comps = build.buildsOf(w)
  let bid = old?.build
  if (a.build !== undefined) {
    const k = String(a.build).trim()
    if (k === 'none') bid = 'none'
    else {
      const c = build.findBuild(w, k)
      if (!c) return fail(`没有叫「${k}」的编译组件（有：${comps.map((x) => `「${x.name}」`).join('、') || '还没有，先 build_set'}；不编译写 none）`)
      bid = c.id
    }
  }
  if (!bid && comps.length > 1) return fail(`「${w.name}」有好几个编译组件（${comps.map((x) => `「${x.name}」`).join('、')}）：用 build 说这个目标发哪个`)
  if (pkg && (bid === 'none' || !comps.length)) return fail('存进安装包要先有编译组件（编出 apk / ipa / msix 这些的）：先 build_set')
  // 签名（安卓 apk / aab）：只认这个员工能用的安卓签名证书；none = 不签
  let sign = old?.sign
  if (a.sign !== undefined) {
    const k = String(a.sign).trim()
    if (!k || k === 'none') sign = undefined
    else {
      const c = findAndroidCert(emp, k)
      if (typeof c === 'string') return fail(c)
      sign = c.id
    }
  }
  const env = a.env !== undefined ? String(a.env).trim().slice(0, 20) || undefined : old?.env
  const prod = deployProtected({ env, servers: svs.map((s) => s!.id) }, (id) => get<Server>('servers', id))
  // 权限：生产一律「发前问主人」；主人设过的不能往松了改
  const rank = { off: 0, ask: 1, auto: 2 } as const
  let ai: 'auto' | 'ask' | 'off' = a.permission === 'auto' && !prod ? 'auto' : a.permission === 'ask' || prod ? 'ask' : old?.ai ?? 'auto'
  // 主人设过「每次问我」、员工要改成「直接发」（非生产）：不悄悄忽略，出卡片让主人本人点（放宽安全只能主人本人定）
  let loosened = false
  if (old?.ai && rank[ai] > rank[old.ai]) {
    const yes = await confirmCard(run, emp, { title: `让「${emp.name}」以后直接发「${w.name} → ${name}」`, detail: `现在：每次发之前问你 → 改成：${emp.name} 自己发（发到 ${svs.map((s) => s!.name).join('、')}，不是生产）`, why: '放宽发布权限只能你本人定；不同意就照旧每次问你', danger: true })
    if (yes) loosened = true
    else ai = old.ai
  }
  // 能发哪些分支、只发哪个目标验证过的包、冻结窗口
  let branches = old?.branches
  if (a.branches !== undefined) {
    branches = (Array.isArray(a.branches) ? a.branches : [String(a.branches)]).map((x) => String(x).trim()).filter(Boolean).slice(0, 20)
    const badB = branches.find((b) => !/^[\w*?][\w./*?-]{0,199}$/.test(b) || b.includes('..'))
    if (badB) return fail(`分支「${badB}」写得不对（字母数字 . / - _，* 代表任意，比如 feature_*）`)
  }
  let promoteFrom = old?.promoteFrom
  if (a.promoteFrom !== undefined) {
    const k = String(a.promoteFrom).trim()
    if (!k || k === 'none') promoteFrom = undefined
    else {
      const src = (w.deploys ?? []).find((d) => d.name === k || d.id === k)
      if (!src) return fail(`没有叫「${k}」的发布目标（release_list 看）`)
      if (src.id === old?.id || src.name === name) return fail('不能只发它自己验证过的包')
      promoteFrom = src.id
    }
  }
  let freeze = old?.freeze
  if (a.freeze !== undefined) {
    const list: { from: number; to: number; note?: string }[] = []
    for (const f of Array.isArray(a.freeze) ? a.freeze : []) {
      const from = Date.parse(String(f?.from ?? '')), to = Date.parse(String(f?.to ?? ''))
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return fail(`冻结窗口时间不对：${JSON.stringify(f)}（from / to 写带时区的时间，比如 2026-12-12T09:00+08:00，结束要晚于开始）`)
      if (to > Date.now()) list.push({ from, to, ...(f.note ? { note: String(f.note).slice(0, 60) } : {}) })
    }
    freeze = list.slice(0, 50)
  }
  const next: Deploy = {
    ...(old ?? { id: uid('dp'), keep: 5, autoRollback: true }), name, env, build: bid, servers: svs.map((s) => s!.id), package: pkg, dir: pkg ? undefined : dir || undefined,
    script: a.script !== undefined ? String(a.script).trim().replace(/[^\w./-]/g, '') || undefined : old?.script,
    command: a.command !== undefined ? String(a.command).trim().slice(0, 4000) || undefined : old?.command,
    health: health || undefined, keep: a.keep ? Math.max(1, Math.min(Number(a.keep) || 5, 30)) : old?.keep ?? 5, ai, sign,
    branches: branches?.length ? branches : undefined, promoteFrom, freeze: freeze?.length ? freeze : undefined,
  }
  // 放宽发布的护栏（能发的分支变多、去掉 / 换掉「只发验证过的」、去掉 / 缩短冻结窗口）：主人本人点卡片
  if (old) {
    const wasRule = releases.branchRule(w, old), nowRule = releases.branchRule(w, next)
    const looser: string[] = []
    if (wasRule && (!nowRule || nowRule.some((b) => !wasRule.includes(b)))) looser.push(`能发的分支：${wasRule.join('、')} → ${nowRule ? nowRule.join('、') : '不限'}`)
    if (old.promoteFrom && old.promoteFrom !== next.promoteFrom) looser.push(`不再只发「${(w.deploys ?? []).find((d) => d.id === old.promoteFrom)?.name ?? old.promoteFrom}」验证过的包${next.promoteFrom ? `（改成「${(w.deploys ?? []).find((d) => d.id === next.promoteFrom)?.name}」）` : ''}`)
    const gone = (old.freeze ?? []).filter((f) => f.to > Date.now() && !(next.freeze ?? []).some((g) => g.from <= f.from && g.to >= f.to))
    if (gone.length) looser.push(`去掉 / 缩短冻结窗口：${gone.map((f) => releases.freezeText(f)).join('；')}`)
    if (looser.length) {
      const yes = await confirmCard(run, emp, { title: `放宽「${w.name} → ${name}」的发布限制`, detail: looser.join('\n'), why: '放宽发布的护栏只能你本人定；不同意就照旧', danger: true })
      if (!yes) { next.branches = old.branches; next.promoteFrom = old.promoteFrom; next.freeze = old.freeze }
      else loosened = true
    }
  }
  // 部署目录登记成「能部署」（发布要求的）：没登记的补上
  const added: string[] = []
  if (next.dir) for (const s of svs) if (!releases.dirAllowed(s!, next.dir)) {
    const cur = get<Server>('servers', s!.id)!
    const sv2 = { ...cur, dirs: [...(cur.dirs ?? []), { path: next.dir, mode: 'deploy' as const, note: `${w.name} · ${name}（${emp.name} 登记）` }] }
    put('servers', sv2); emit({ t: 'put', coll: 'servers', item: sv2 }); added.push(s!.name)
  }
  const cur = get<Workspace>('workspaces', w.id)!
  const deploys = old ? (cur.deploys ?? []).map((d) => (d.id === old.id ? next : d)) : [...(cur.deploys ?? []), next]
  const w2 = { ...cur, deploys }
  put('workspaces', w2); emit({ t: 'put', coll: 'workspaces', item: w2 })
  audit({ via: emp.name, action: old ? 'release.target.update' : 'release.target.create', target: `${w.name} → ${name}（${svs.map((s) => s!.name).join('、')}${next.dir ? ` ${next.dir}` : ''}）${loosened ? ' · 权限改成直接发' : ''}`, level: loosened ? '危险' : '写', result: '成功', how: loosened ? '员工改、主人本人同意' : '员工' })
  const signText = next.sign ? `、用证书「${get<Credential>('credentials', next.sign)?.name ?? next.sign}」签名` : ''
  if (pkg) return ok(`${old ? '已改' : '已建'}发布目标「${name}」：编 ${buildLabel(w, next)}${signText}${!next.sign && pkg.platform === 'android' ? '（没签名：安卓包没签名装不上，用 sign 选一张证书）' : ''}，存进安装包 ${packages.PLATFORMS[pkg.platform].label} · ${packages.CHANNELS[pkg.channel]}（那一格只留最新）；${ai === 'auto' ? '你可以直接发' : '每次发之前会问主人'}。先 build_try 编通，再 release_publish。`)
  const rule = releases.branchRule(w2, next)
  const guard = [rule ? `只能发分支 ${rule.join('、')}` : '', next.promoteFrom ? `只发「${(w2.deploys ?? []).find((d) => d.id === next.promoteFrom)?.name}」验证过的包` : '', next.freeze?.length ? `冻结 ${next.freeze.map((f) => releases.freezeText(f)).join('；')}` : ''].filter(Boolean).join('；')
  return ok(`${old ? '已改' : '已建'}发布目标「${name}」：发 ${buildLabel(w, next)}${signText}，发到 ${svs.map((s) => s!.name).join('、')}${next.dir ? `，目录 ${next.dir}` : ''}${added.length ? `（已在 ${added.join('、')} 上把它登记成能部署）` : ''}${guard ? `；${guard}` : ''}；${ai === 'auto' ? '你可以直接发' : '每次发之前会问主人'}${prod && a.permission === 'auto' ? '（有生产服务器，只能「发前问主人」，这是 Opero 的规矩，主人也改不了；别让主人去页面上改）' : a.permission === 'auto' && ai !== 'auto' ? '（主人没同意放宽，照旧每次问）' : ''}。先 build_try 编通，再 release_publish。`)
}

/** 员工能用的签名证书（主人允许员工用、给这个员工开了） */
function myCerts(emp: Employee) { return all<Credential>('credentials').filter((c) => c.group === '签名证书' && c.aiAllowed && emp.creds?.includes(c.id)) }
/** 按名字找能签安卓的证书；找不到 / 不是安卓的 / 没给这个员工开，说清楚为什么 */
function findAndroidCert(emp: Employee, key: string): Credential | string {
  const any = all<Credential>('credentials').find((c) => c.group === '签名证书' && (c.name === key || c.id === key))
  const list = myCerts(emp).filter((c) => certType(c.id) === 'android').map((c) => `「${c.name}」`).join('、') || '没有'
  if (!any) return `没有叫「${key}」的签名证书（你能用的安卓证书：${list}）`
  if (certType(any.id) !== 'android') return `「${any.name}」是${CERT_TYPES[certType(any.id)]}，不能签安卓包（你能用的安卓证书：${list}）`
  return credBlock(emp, any.id, '签名') || any
}

async function credCreate(run: Run, emp: Employee, a: { action?: string; server?: string; write?: boolean; alias?: string; cn?: string; admin?: string; db?: string; user?: string; access?: string; name?: string; length?: number; note?: string; project?: string; credential?: string; why?: string }): Promise<ToolResult> {
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  const ws = a.project ? findWs(a.project) : emp.workspace ? get<Workspace>('workspaces', emp.workspace) : undefined
  if (a.action === 'secret') {
    const r = await callApi('POST', '/api/credentials/derive', { type: 'secret', name: a.name, length: a.length, note: a.note, by: emp.id, ws: ws?.id }, false)
    if (!r.ok) return fail(r.msg)
    return ok(`已生成随机密钥并存好：「${(r.data as Credential).name}」，已经开给你。用的时候写 {{secret:${(r.data as Credential).name}}}（比如 file_write 写 .env），值你看不到。`)
  }
  if (a.action === 'db') {
    const admin = findCred(a.admin)
    if (!admin) return fail('没有这个管理员库账号（list_credentials 看你能用的）')
    const blocked = credBlock(emp, admin.id, `管理员库账号「${admin.name}」`)
    if (blocked) return fail(blocked)
    const db = String(a.db ?? '').trim()
    const user = String(a.user ?? '').trim() || db
    const access = a.access === 'ro' ? 'ro' : 'rw'
    let plan: Awaited<ReturnType<typeof derived.planDb>>
    try { plan = await derived.planDb({ admin, db, user, access }) } catch (e) { return fail((e as Error).message) }
    const preview = derived.showSql(Object.values(derived.dbSql(plan.ds.kind, db, user, 'OPEROPW', access, plan.dbExists)).flat(), 'OPEROPW')
    // 生产实例、或者审核方式不是「自动」：先给主人看要执行的语句（密码打码）
    if (isProtected(plan.ds) || emp.approval !== 'auto') {
      const yes = await confirmCard(run, emp, { title: `在「${admin.name}」上${plan.dbExists ? '' : `建库 ${db}、`}建账号 ${user}（${access === 'rw' ? '只能读写这个库' : '只读这个库'}）`, detail: preview, why: String(a.why ?? ''), danger: isProtected(plan.ds), note: '密码由 Opero 随机生成、直接存进保险箱，员工看不到；建好的账号存成新的数据库凭证、开给这个员工' })
      if (!yes) return fail('主人没同意')
    }
    const r = await callApi('POST', '/api/credentials/derive', { type: 'db', parent: admin.id, db, user, access, name: a.name, by: emp.id, ws: ws?.id }, true)
    if (!r.ok) return fail(r.msg)
    const c = r.data as Credential
    return ok(`已建好：${plan.dbExists ? `库 ${db} 本来就有，` : `库 ${db}、`}账号 ${user}（${access === 'rw' ? '读写这个库' : '只读'}）。存成凭证「${c.name}」，已经开给你${c.test ? `，测试连接${c.test.ok ? '通过' : `没通过：${c.test.msg}`}` : ''}。\n写配置用 {{secret:${c.name}}} 填密码（地址 ${c.meta?.host}:${c.meta?.port}，库 ${db}，用户 ${user}）；查库用 db_query database=${c.name}。`)
  }
  if (a.action === 'ssh') {
    const sv = findSv(a.server)
    if (!sv) return fail('没有这台服务器（list_servers 看）')
    const user = String(a.user ?? '').trim() || sv.user || 'root'
    return gated(run, emp, { lvl: 'write', title: `给「${sv.name}」的 ${user} 加一把 SSH 公钥`, detail: '私钥由 Opero 生成、存进保险箱，员工看不到；删凭证时公钥一起摘掉', why: String(a.why ?? '') },
      (v) => callApi('POST', '/api/credentials/derive', { type: 'ssh', server: sv.id, user, name: a.name, by: emp.id, ws: ws?.id }, v))
      .then((r) => { if (r.isError) return r; const c = JSON.parse(r.text) as Credential; return ok(`已生成并挂好：「${c.name}」（${user}@${sv.ip}:${sv.port ?? 22}）${c.test ? `，测试登录${c.test.ok ? '通过' : `没通过：${c.test.msg}`}` : ''}。要在别的机器上用：file_write 把 {{secret:${c.name}}} 写成私钥文件（权限 600）。`) })
  }
  if (a.action === 'deploy_key') {
    const w = ws
    if (!w) return fail('哪个项目（project）')
    const blocked = w.credential ? credBlock(emp, w.credential, `项目「${w.name}」的仓库令牌`) : '这个项目没有仓库令牌'
    if (blocked) return fail(blocked)
    return gated(run, emp, { lvl: a.write ? 'owner' : 'write', title: `给仓库「${w.name}」加一个${a.write ? '能推送' : '只读'}的部署密钥`, detail: `${w.repo}；私钥存进保险箱，员工看不到；删凭证时从仓库上摘掉`, why: String(a.why ?? '') },
      (v) => callApi('POST', '/api/credentials/derive', { type: 'deploy', ws: w.id, write: !!a.write, name: a.name, by: emp.id }, v))
      .then((r) => { if (r.isError) return r; const c = JSON.parse(r.text) as Credential; return ok(`已挂到仓库：「${c.name}」（${a.write ? '能推送' : '只读'}）。服务器上用：file_write 把 {{secret:${c.name}}} 写成私钥文件（600），git clone ${c.meta?.sshUrl}（GIT_SSH_COMMAND="ssh -i <私钥文件> -o IdentitiesOnly=yes"）。`) })
  }
  if (a.action === 'android_keystore') {
    const r = await callApi('POST', '/api/credentials/derive', { type: 'android', name: a.name, alias: a.alias, cn: a.cn, by: emp.id, ws: ws?.id }, false)
    if (!r.ok) return fail(r.msg)
    const c = r.data as Credential
    return ok(`已生成安卓签名证书「${c.name}」（${c.test?.msg ?? ''}），已经开给你：建发布目标时 release_target_set sign=${c.name}。这把证书以后不能换（换了已装的手机装不上新版本），Opero 加密存着；主人想另外备份可以在「凭证」里查看。`)
  }
  if (a.action === 'rotate') {
    const c = findCred(a.credential)
    if (!c) return fail('没有这个凭证')
    if (!c.meta?.derived) return fail('这个凭证不是 Opero 开的，换不了：要换就请主人到「凭证」里改')
    const blocked = credBlock(emp, c.id, `凭证「${c.name}」`)
    if (blocked) return fail(blocked)
    const prod = /生产|正式|prod/i.test(c.env)
    return gated(run, emp, { lvl: prod ? 'owner' : 'write', title: `换「${c.name}」的${c.meta.derived === 'db' ? '密码（库里一起改）' : c.meta.derived === 'ssh' || c.meta.derived === 'deploy' ? '密钥（远端一起换）' : '值'}`, detail: '换完之前用旧值的地方（.env、服务）要马上改成新的，不然会连不上', why: String(a.why ?? '') },
      (v) => callApi('POST', `/api/credentials/${c.id}/rotate`, { by: emp.name }, v)).then((r) => r.isError ? r : ok(`已换好「${c.name}」。用到它的配置重新写一遍（{{secret:${c.name}}}）再重启服务。`))
  }
  return fail('action：db / secret / rotate')
}

type ReqField = { key: string; label: string; secret?: boolean; multiline?: boolean; optional?: boolean; hint?: string }
async function projectConfig(run: Run, emp: Employee, a: { workspace?: string; action?: string; target?: string; key?: string; value?: string; credential?: string; part?: string; length?: number; path?: string; format?: string; why?: string }): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目（不填就是你自己的项目）')
  const targets = (w.deploys ?? []).filter((d) => !d.package)
  if (a.action === 'show' || !a.action) {
    const r = await callApi('GET', `/api/workspaces/${w.id}/config`)
    if (!r.ok) return fail(r.msg)
    const list = (r.data.targets as any[]).filter((t) => !a.target || t.name === a.target || t.id === a.target)
    return ok(JSON.stringify(list, null, 1) + (list.length ? '' : '\n（还没有发到服务器的发布目标：先 release_target_set）'))
  }
  const d = targets.find((x) => x.name === a.target || x.id === a.target) ?? (targets.length === 1 ? targets[0] : undefined)
  if (!d) return fail(`哪个发布目标（target）：${targets.map((x) => x.name).join(' / ') || '还没有，先 release_target_set'}`)
  const prod = deployProtected(d, (id) => get<Server>('servers', id))
  const lvl: Lvl = prod ? 'owner' : 'write'
  const items = d.config?.items ?? []
  const put2 = (title: string, body: Record<string, unknown>, detail = '') => gated(run, emp, { lvl, title: `「${w.name} → ${d.name}」配置：${title}`, detail, why: String(a.why ?? '') }, (v) => callApi('PUT', `/api/workspaces/${w.id}/config/${d.id}`, { ...body, by: emp.name }, v))
  const key = String(a.key ?? '').trim()
  switch (a.action) {
    case 'set':
      if (!key) return fail('key')
      return put2(`${key} = ${String(a.value ?? '').slice(0, 80)}`, { items: [...items.filter((x) => x.key !== key), { key, value: String(a.value ?? '') }] })
    case 'secret': {
      if (!key) return fail('key')
      const c = findCred(a.credential)
      if (!c) return fail('没有这个凭证（list_credentials 看）')
      const blocked = credBlock(emp, c.id, `凭证「${c.name}」`)
      if (blocked) return fail(blocked)
      if (c.meta?.parts && !a.part) return fail(`「${c.name}」存了好几样，part 写哪一样：${c.meta.parts}`)
      return put2(`${key} ← 凭证「${c.name}${a.part ? `.${a.part}` : ''}」`, { items: [...items.filter((x) => x.key !== key), { key, cred: c.id, ...(a.part ? { part: a.part } : {}) }] }, '值存在保险箱里，员工看不到')
    }
    case 'gen':
      if (!key) return fail('key')
      return gated(run, emp, { lvl, title: `「${w.name} → ${d.name}」配置：生成随机的 ${key}（${Number(a.length) || 32} 位）`, detail: '存进保险箱，员工看不到；主人能在 Opero 里查看、复制', why: String(a.why ?? '') },
        (v) => callApi('POST', `/api/workspaces/${w.id}/config/${d.id}/gen`, { key, length: a.length, by: emp.id }, v))
        .then((r) => (r.isError ? r : ok(`已生成 ${key}，存进保险箱（凭证「${w.name} · ${d.name} · ${key}」）。要粘贴到别的平台的，请主人在项目「配置」里点「查看」复制。下次发布会写进配置文件；现在就要生效用 apply。`)))
    case 'unset':
      if (!items.some((x) => x.key === key)) return fail(`没有 ${key}`)
      return put2(`去掉 ${key}`, { items: items.filter((x) => x.key !== key) })
    case 'file': {
      const f = String(a.path ?? '').trim()
      return put2(`写到 ${f || '.env'}（${a.format === 'json' ? 'JSON' : '.env'}）`, { file: f, format: a.format === 'json' ? 'json' : 'env' })
    }
    case 'apply':
      return gated(run, emp, { lvl, title: `把「${w.name} → ${d.name}」的配置下发到服务器${projconfig.serviceOf(w, d) ? `并重启 ${projconfig.serviceOf(w, d)}` : ''}`, detail: `${d.dir ?? ''}/${projconfig.fileOf(d.config)}（${items.length} 项）`, why: String(a.why ?? '') },
        (v) => callApi('POST', `/api/workspaces/${w.id}/config/${d.id}/apply`, { by: emp.name }, v))
  }
  return fail('action：show / set / secret / gen / unset / file / apply')
}

function requestCredential(emp: Employee, a: { group?: string; kind?: string; why?: string; perms?: string; fields?: ReqField[] }): ToolResult {
  const kind = String(a.kind ?? '').trim()
  // 收款渠道一律在「支付」（员工写成「其它」也认）
  const group = /微信支付|支付宝|支付|stripe|paypal/i.test(kind) && (!a.group || a.group === '其它') ? '支付' : String(a.group ?? '其它')
  // Opero 还没有这一类的表单时：员工说清楚要哪几样，新增页照着出输入框（不是秘密的放普通字段，秘密的加密存成好几样）
  const fields = (Array.isArray(a.fields) ? a.fields : []).filter((f) => f && /^[A-Za-z]\w{0,29}$/.test(String(f.key)) && String(f.label ?? '').trim()).slice(0, 12)
    .map((f) => ({ key: String(f.key), label: String(f.label).slice(0, 60), ...(f.secret ? { secret: true } : {}), ...(f.multiline ? { multiline: true } : {}), ...(f.optional ? { optional: true } : {}), ...(f.hint ? { hint: String(f.hint).slice(0, 120) } : {}) }))
  const card: Card = {
    id: uid('c'), type: 'generic', v: 1, state: 'open', level: 'warn',
    data: { title: `要一个${kind ? ` ${kind} ` : ''}${group === '其它' ? '凭证' : group + '凭证'}`, tag: '要你给', credReq: { emp: emp.id, group, kind },
      rows: [['用来做什么', String(a.why ?? '')], ...(a.perms ? [['要勾的权限', String(a.perms)]] : []), ['怎么给', '点「去添加」，按页面上的步骤拿到后贴进去保存；存好自动给我用，我接着做'], ['现在不想给', '点「以后再说」：卡片收起、红点消掉，我先做不需要它的部分']] },
    actions: [{ id: 'add', label: '去添加', style: 'primary', panel: 'credentialEdit', args: { group, ...(kind ? { kind } : {}), ...(fields.length ? { fields: JSON.stringify(fields) } : {}) } }, { id: 'later', label: '以后再说', style: 'ghost' }],
  }
  empSays(emp.id, { kind: 'card', card }, card.data.title, true)
  return ok('已发卡片给主人：存好后你会收到一条消息（凭证名字），收到再接着做；现在先做不需要它的部分，做不了就先停下')
}

/** 这个发布目标发什么：组件名 + 怎么编；不编译 / 没选清楚的说明白 */
function buildLabel(w: Workspace, d: Deploy): string {
  try { const b = build.buildForDeploy(w, d); return b ? `${b.name}（${providerName(b)}）` : '不编译，只跑部署命令' } catch (e) { return (e as Error).message }
}
function releaseList(a: { workspace?: string }): ToolResult {
  const wss = a.workspace ? [findWs(a.workspace)].filter(Boolean) as Workspace[] : all<Workspace>('workspaces').filter((w) => w.deploys?.length)
  const sv = (id?: string) => (id ? get<Server>('servers', id)?.name ?? id : undefined)
  return ok(JSON.stringify(wss.map((w) => ({
    workspace: w.name,
    builds: build.buildsOf(w).map((x) => `${x.name}：${providerName(x)}`), targets: (w.deploys ?? []).map((d) => ({ name: d.name, env: d.env ?? releases.serversOf(d).map((x) => get<Server>('servers', x)?.env).filter(Boolean).join(' / '), production: deployProtected(d, (x) => get<Server>('servers', x)), build: buildLabel(w, d), servers: releases.serversOf(d).map((x) => sv(x)), dir: d.dir, sign: !!d.sign, health: d.health, permission: d.ai ?? 'ask', running: releases.running(w.id, d.id),
      branches: releases.branchRule(w, d) ?? '不限（release_publish 必须写 branch）', promoteFrom: d.promoteFrom ? (w.deploys ?? []).find((x) => x.id === d.promoteFrom)?.name : undefined, freeze: (d.freeze ?? []).map((f) => releases.freezeText(f)), frozenNow: releases.frozen(d) ? true : undefined })),
    latest: releases.list({ ws: w.id, limit: 5 }).map(releases.summary),
  })), null, 1))
}
async function releasePublish(run: Run, emp: Employee, a: { workspace?: string; target?: string; note?: string; reason?: string; branch?: string; from?: string }): Promise<ToolResult> {
  const w = findWs(String(a.workspace ?? '') || emp.workspace)
  if (!w) return fail('没有这个项目（release_list 看）')
  const d = (w.deploys ?? []).find((x) => x.name === a.target || x.id === a.target)
  if (!d) return fail(`「${w.name}」没有叫「${a.target}」的发布目标（release_list 看）`)
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  const mode = d.ai ?? 'ask'
  if (mode === 'off') return fail(`「${w.name} → ${d.name}」设成了不许员工发：告诉主人去网页上发`)
  // 发什么：用别处验证过的包（from），或者某个分支（必须写）
  let from: Release | undefined
  try { from = a.from ? releases.resolveFrom(w, d, String(a.from)) : undefined } catch (e) { return fail((e as Error).message) }
  const rule = releases.branchRule(w, d)
  if (!from && d.promoteFrom) {
    const ps = releases.promotable(w, d).slice(0, 5)
    return fail(`「${d.name}」只发「${(w.deploys ?? []).find((x) => x.id === d.promoteFrom)?.name}」验证过的包：用 from 写那边的目标名（= 它现在线上那一份）或者发布编号。能用的：${ps.map((r) => `${r.id}（${r.targetName} ${r.version}，${r.branch ?? '?'}，${new Date(r.started).toLocaleString('zh-CN')}）`).join('；') || '还没有'}`)
  }
  const branch = from ? undefined : String(a.branch ?? '').trim()
  if (!from && !branch) return fail(`发哪个分支？branch 必须写${rule ? `：「${d.name}」能发 ${rule.join('、')}` : `（项目分支是 ${w.branch}）`}；也可以用 from 发别的环境验证过的包`)
  if (branch && !releases.branchAllowed(w, d, branch)) return fail(`「${d.name}」不能发分支 ${branch}：只能发 ${rule!.join('、')}`)
  const what = from ? `用 ${from.targetName} ${from.version} 的包（提交 ${from.sha.slice(0, 7)}${from.branch ? `，分支 ${from.branch}` : ''}），不重新编` : `分支 ${branch}`
  // 冻结窗口里：主人本人点卡片才发
  const fz = releases.frozen(d)
  let force = false
  if (fz) {
    const yes = await confirmCard(run, emp, { title: `冻结窗口里发布 ${w.name} → ${d.name}`, detail: `冻结：${releases.freezeText(fz)}\n这次：${what}\n${a.note ?? ''}`, why: String(a.reason ?? ''), danger: true })
    if (!yes) return fail(`「${d.name}」在冻结窗口里（${releases.freezeText(fz)}），主人没同意发`)
    force = true
  } else if (mode === 'ask') {
    const svs = releases.serversOf(d).map((id) => get<Server>('servers', id)).filter(Boolean) as Server[]
    const yes = await confirmCard(run, emp, { title: `发布 ${w.name} → ${d.name}`, detail: `${a.note ?? ''}\n\n发：${what}\n编译：${buildLabel(w, d)}\n发到：${svs.map((x) => x.name).join('、')}${d.dir ? `（${d.dir}）` : ''}${d.command ? `\n部署命令：${d.command}` : ''}`, why: String(a.reason ?? ''), danger: deployProtected(d, (id) => get<Server>('servers', id)), scope: { key: `rel:${w.id}:${d.id}`, label: `发布 ${w.name} → ${d.name}` } })
    if (!yes) return fail('主人没同意')
  }
  try {
    const r = releases.start(w, d.id, { by: emp.name, emp, sid: run.sid, note: a.note ?? a.reason, branch, from, force })
    return ok(`已开始发布（${r.id}，${what}），进度在聊天的卡片里；发完我会告诉你结果${mode === 'auto' ? '，失败会把原因发给你接着修' : ''}`)
  } catch (e) { return fail((e as Error).message) }
}
function releaseStatus(a: { id?: string; workspace?: string }): ToolResult {
  if (a.id) {
    const r = get<Release>('releases', String(a.id))
    if (!r) return fail('没有这次发布')
    return ok(`${JSON.stringify(releases.summary(r), null, 1)}\n\n输出（最后一段）：\n${r.tail ?? '（没有）'}`)
  }
  const w = a.workspace ? findWs(a.workspace) : undefined
  return ok(JSON.stringify(releases.list({ ws: w?.id, limit: 3 }).map((r) => ({ ...releases.summary(r), tail: (r.tail ?? '').slice(-1500) })), null, 1))
}

// ---------- 数据库 ----------
async function dbQuery(run: Run, emp: Employee, a: { database?: string; db?: string; sql?: string; reason?: string }): Promise<ToolResult> {
  const k = String(a.database ?? '')
  const list = all<DataSource>('dataSources')
  // 给的是整个实例里的某个库名，也认：找到那个实例，在这个库里查
  const ds = list.find((d) => d.id === k || d.name === k || (d.db && d.db === k)) ?? list.find((d) => !d.db && d.dbs?.includes(k))
  if (!ds) return fail('没有这个库（用 list_databases 看名字）')
  const db = String(a.db ?? '').trim() || (!ds.db && ds.dbs?.includes(k) ? k : '')
  if (db && ds.db && db !== ds.db) return fail(`「${ds.name}」只接了库 ${ds.db}`)
  const sql = String(a.sql ?? '').trim()
  const blocked = credBlock(emp, ds.credential, `库「${ds.name}」的账号`)
  if (blocked) return fail(blocked)
  const read = isReadSql(sql, ds.kind)
  if (!read) {
    if (!ds.writable) return fail('这个库只接了只读账号，不能改数据')
    if (emp.approval === 'plan') return fail('现在是「只看不改」')
    const danger = /\b(drop|truncate|alter)\b/i.test(sql) || (/^\s*(delete|update)\b/i.test(sql) && !/\bwhere\b/i.test(sql))
    // 生产库、危险语句、或者审核方式不是「自动」才问主人；测试 / 开发库直接改
    const yes = !danger && !isProtected(ds) && emp.approval === 'auto' ? true : await confirmCard(run, emp, { title: `改 ${ds.name}（${ds.env}）的数据`, detail: sql, why: String(a.reason ?? ''), danger: danger || isProtected(ds), note: '改之前没有自动快照，确认 SQL 没问题再点', scope: danger ? undefined : { key: `ds:${ds.id}`, label: `改 ${ds.name} 的数据` } })
    if (!yes) return fail('主人没同意')
  }
  try {
    const r = await runQuery(ds, sql, { write: !read, db: db || undefined })
    audit({ via: emp.name, action: read ? 'db.query' : 'db.exec', target: `${ds.name} · ${sql.slice(0, 100)}`, level: read ? '读' : '写', result: '成功', how: read ? '只读事务' : '本人同意后执行' })
    return ok(resultText(r))
  } catch (e) {
    audit({ via: emp.name, action: read ? 'db.query' : 'db.exec', target: `${ds.name} · ${sql.slice(0, 100)}`, level: read ? '读' : '写', result: '失败', how: (e as Error).message.slice(0, 80) })
    return fail(`出错了：${(e as Error).message}`)
  }
}

// ---------- 代码 ----------
async function gitSync(emp: Employee, a: { workspace?: string; rebase?: boolean; push?: boolean }): Promise<ToolResult> {
  const k = String(a.workspace ?? '') || emp.workspace
  const w = all<Workspace>('workspaces').find((x) => x.id === k || x.name === k)
  if (!w) return fail('没有这个项目')
  // 别的项目：要那个项目的仓库凭证给了你才行（不然谁都能拿别的项目的令牌推拉）
  if (w.id !== emp.workspace) {
    const blocked = credBlock(emp, w.credential, `项目「${w.name}」的仓库`)
    if (blocked) return fail(`${blocked}。要动别的项目的仓库，用 request_permission 申请它的凭证`)
  }
  const out = await syncWorkspace(w, { rebase: a.rebase, push: a.push })
  audit({ via: emp.name, action: a.push ? 'git.push' : 'git.sync', target: w.name, level: a.push ? '写' : '读', result: /失败/.test(out) ? '失败' : '成功', how: '用主人的令牌' })
  return { text: out, isError: /失败/.test(out) }
}

// ---------- 知识库 ----------
const findKb = (k: string) => all<KbDoc>('kb').find((d) => d.id === k || d.name === k)
function kbSearch(q: string): ToolResult {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  const docs = all<KbDoc>('kb').map((d) => {
    const text = `${d.name}\n${d.summary}\n${d.body ?? ''}`.toLowerCase()
    const score = words.reduce((n, w) => n + (text.split(w).length - 1), 0)
    const i = words.length ? text.indexOf(words[0]) : 0
    return { d, score, snippet: (d.body ?? d.summary).slice(Math.max(0, i - 80), i + 220) }
  }).filter((x) => x.score > 0 || !words.length).sort((a, b) => b.score - a.score).slice(0, 8)
  if (!docs.length) return ok('没找到相关资料')
  return ok(docs.map((x) => `## ${x.d.name}（id ${x.d.id} · ${x.d.kind}）\n${x.snippet}`).join('\n\n'))
}
function kbSave(emp: Employee, a: { name?: string; kind?: string; summary?: string; body?: string }): ToolResult {
  const name = String(a.name ?? '').trim()
  if (!name) return fail('要有名字')
  const old = findKb(name)
  const d: KbDoc = { id: old?.id ?? uid('kb'), name, kind: a.kind ?? old?.kind ?? '其它', summary: String(a.summary ?? old?.summary ?? '').slice(0, 120), body: String(a.body ?? ''), updated: new Date().toLocaleDateString('zh-CN'), by: emp.name }
  put('kb', d)
  emit({ t: 'put', coll: 'kb', item: d })
  audit({ via: emp.name, action: old ? 'kb.update' : 'kb.add', target: name, level: '写', result: '成功', how: '员工整理' })
  return ok(old ? '已更新' : '已加进知识库')
}

// ---------- 建 / 改员工（员工资料里开了「能管员工」的才行，都要主人点确认） ----------
async function empCreate(run: Run, emp: Employee, a: any): Promise<ToolResult> {
  if (!emp.canManage) return fail('你没有管员工的权限：主人在你的档案里打开「能建、改别的员工」才行')
  const name = String(a.name ?? '').trim().slice(0, 30)
  if (!name || !String(a.prompt ?? '').trim()) return fail('名字和职责都要有')
  if (all<Employee>('employees').some((e) => e.name === name)) return fail('已经有同名的员工')
  const ws = a.workspace ? all<Workspace>('workspaces').find((w) => w.id === a.workspace || w.name === a.workspace) : undefined
  if (a.workspace && !ws) return fail('没有这个项目')
  const sv = a.host ? all<Server>('servers').find((x) => x.id === a.host || x.name === a.host) : undefined
  const xk = runner.kindOf(String(a.executor ?? ''))
  const exec = runner.EXEC_NAMES[xk]
  const yes = emp.approval === 'auto' ? true : await confirmCard(run, emp, { title: `建一个员工「${name}」`, detail: `职责：${String(a.title ?? '')}\n执行器：${exec}${ws ? `\n项目：${ws.name}` : ''}${sv ? `\n跑在：${sv.name}` : ''}\n\n${String(a.prompt).slice(0, 1500)}`, why: '不会给它任何服务器、库、凭证的权限，要的话你自己给' })
  if (!yes) return fail('主人没同意')
  const e: Employee = {
    id: uid('e'), name, role: String(a.role ?? '').trim().slice(0, 20) || undefined, avatar: name.slice(0, 1), color: '#5B4FE9', title: String(a.title ?? '').slice(0, 80), prompt: String(a.prompt).slice(0, 20000), persona: String(a.persona ?? '').slice(0, 200),
    executor: exec, host: sv && (sv.via === 'agent' || sv.id === 'local') ? sv.id : 'local', workspace: ws?.id ?? '', menus: [], model: xk === 'claude' ? 'Opus 5.5' : xk === 'qwen' ? runner.QWEN_MODEL : '执行器默认', effort: 'high', approval: 'edits', notify: 'decide', repo: '',
    works: [{ no: 1, from: new Date().toLocaleDateString('zh-CN'), reason: `「${emp.name}」建的`, host: sv?.name ?? 'Opero 这台' }],
  }
  put('employees', e)
  emit({ t: 'put', coll: 'employees', item: e })
  const s = sessionFor(e.id)
  addMsg(s.id, { from: e.id, kind: 'text', text: `我是「${e.name}」${e.role ? `（${e.role}）` : ''}，${e.title}。「${emp.name}」帮你建的我，有事直接跟我说。` })
  audit({ via: emp.name, action: 'employee.create', target: name, level: '写', result: '成功', how: '主人确认后' })
  return ok(`已建好「${name}」（id ${e.id}），审核方式默认「改文件自动，跑命令要问」，主人可以在它的档案里改`)
}

async function empUpdate(run: Run, emp: Employee, a: any): Promise<ToolResult> {
  if (!emp.canManage) return fail('你没有管员工的权限：主人在你的档案里打开「能建、改别的员工」才行')
  const k = String(a.employee ?? '')
  const to = all<Employee>('employees').find((e) => e.id === k || e.name === k) ?? all<Employee>('employees').find((e) => e.role === k)
  if (!to) return fail('没有这个员工（list_employees 看）')
  if (runner.isWorking(to.id)) return fail(`「${to.name}」正在干活，等它做完再改`)
  const ws = a.workspace === undefined ? undefined : a.workspace === '' ? null : all<Workspace>('workspaces').find((w) => w.id === a.workspace || w.name === a.workspace)
  if (ws === undefined && a.workspace) return fail('没有这个项目')
  const patch: Partial<Employee> = {
    ...(a.title !== undefined ? { title: String(a.title).slice(0, 80) } : {}),
    ...(a.prompt !== undefined ? { prompt: String(a.prompt).slice(0, 20000) } : {}),
    ...(a.persona !== undefined ? { persona: String(a.persona).slice(0, 200) } : {}),
    ...(a.workspace !== undefined ? { workspace: ws?.id ?? '', resumeId: undefined } : {}),
  }
  if (!Object.keys(patch).length) return fail('没有要改的')
  const detail = Object.entries(patch).filter(([k2]) => k2 !== 'resumeId').map(([k2, v]) => `${k2}：${String(v).slice(0, 800)}`).join('\n')
  const yes = emp.approval === 'auto' ? true : await confirmCard(run, emp, { title: `改员工「${to.name}」`, detail, why: '它下次干活时记忆仓库里「我的角色」会跟着改' })
  if (!yes) return fail('主人没同意')
  const next = { ...to, ...patch }
  put('employees', next)
  emit({ t: 'put', coll: 'employees', item: next })
  audit({ via: emp.name, action: 'employee.update', target: to.name, level: '写', result: '成功', how: '主人确认后' })
  return ok(`已改好「${to.name}」`)
}

// ---------- 短信（sms.ts） ----------
async function smsTool(run: Run, emp: Employee, a: { action?: string; credential?: string; to?: string; template?: string; params?: any; text?: string; reason?: string }): Promise<ToolResult> {
  const c = findCred(a.credential)
  if (!c || !sms.isSms(c)) return fail('没有这个短信凭证（list_credentials 看；没有就 request_credential group=短信）')
  const blocked = credBlock(emp, c.id, '发短信')
  if (blocked) return fail(blocked)
  const secret = getSecret(c.id) ?? ''
  if (a.action === 'check') {
    try { return ok(JSON.stringify(await sms.check(c, secret), null, 1)) } catch (e) { return fail((e as Error).message) }
  }
  if (a.action !== 'send') return fail('action：check / send')
  if (emp.approval === 'plan') return fail('现在是「只看不改」')
  let to: string[]
  try { to = sms.phones(String(a.to ?? '')) } catch (e) { return fail((e as Error).message) }
  if (!to.length) return fail('发给谁：to = 手机号')
  const params = typeof a.params === 'string' ? (() => { try { return JSON.parse(a.params) } catch { return undefined } })() : a.params
  const what = c.kind === 'AWS 短信' ? String(a.text ?? '') : `模板 ${a.template || sms.templatesOf(c)[0] || '?'}${params ? `，变量 ${JSON.stringify(params)}` : ''}`
  // 发到真人手机上、每条要钱：每次都问（开着少确认可以「2 小时内同类不再问」）
  const yes = await confirmCard(run, emp, { title: String(a.reason ?? '').trim() || `发短信给 ${to.join('、')}`, detail: `用「${c.name}」发给：${to.join('、')}\n${what}`, why: '短信发到真人手机上，每条要钱', note: `${to.length} 个号码`, scope: { key: `sms:${c.id}`, label: `用「${c.name}」发短信` } })
  if (!yes) return fail('主人没同意')
  try {
    const r = await sms.send(c, secret, { to, template: a.template, params, text: a.text })
    audit({ via: emp.name, action: 'sms.send', target: `${c.name} · ${to.join(',').slice(0, 60)}`, level: '写', result: r.ok ? '成功' : '失败', how: '主人同意后发' })
    return r.ok ? ok(r.msg) : fail(r.msg)
  } catch (e) { return fail((e as Error).message) }
}

// ---------- 调试机（debug.ts，docs/调试机.md） ----------
debug.hooks.tell = (empId, text) => { void runner.send(empId, text).catch(() => {}) }
function debugStatus(emp: Employee): ToolResult {
  const ms = debug.listMachines()
  if (!ms.length) return ok('还没有调试机：主人在 Mac 上装好 Opero 桌面端、登录后就有了（docs/调试机.md）')
  const q = debug.queueView()
  return ok(JSON.stringify(ms.map((m) => ({
    machine: m.name, online: m.online, lastSeen: m.online ? undefined : debug.ago(m.seen), allowControl: m.allow.control, allowBuild: m.allow.build, ownerUsingIt: m.ownerBusy || undefined,
    // Mac 上装了哪些（没装的要用到时跟主人说）：Unity / Cocos 版本、Xcode、idb（iOS 点击）、微信开发者工具、esptool
    tools: m.env, missing: ([['idb', 'idb（iOS 的点击、输入要它：brew install idb-companion && pip3 install fb-idb）'], ['wechatDevtools', '微信开发者工具（小程序预览 / 上传 / 测试要它，并在设置里打开服务端口）'], ['esptool', 'esptool（ESP32 烧固件要它：pip3 install esptool）']] as const).filter(([k]) => m.env?.[k] === false).map(([, v]) => v),
    devices: m.devices.map((d) => {
      const r = q.find((x) => x.machine === m.id && x.device === d.id)
      return { device: d.name, id: d.id, kind: d.kind, size: d.w && d.h ? `${d.w}×${d.h}` : undefined, os: d.os, state: d.state, usedBy: r?.users.map((u) => u.emp === emp.id ? '你' : `${u.name}（${u.task}）`), queue: r?.waiting.map((w) => w.emp === emp.id ? '你' : w.name), offeredTo: r?.offer ? (r.offer.emp === emp.id ? '你（快来接）' : r.offer.emp) : undefined }
    }),
  })), null, 1))
}
/** 拿到一台（拿着的就用它；没拿着就要一台空的，忙就排队回位置） */
async function debugTake(emp: Employee, a: { device?: string; kind?: string; task?: string; machine?: string }): Promise<{ m: debug.Machine; d: debug.DebugDevice } | ToolResult> {
  // 手里拿着的：指定了设备就要是那台；没指定就要种类对得上（拿着 iPhone 再烧 ESP32，不能拿 iPhone 去烧）
  const kindOf = (x: { machine: string; device: string }) => debug.machine(x.machine)?.devices.find((d) => d.id === x.device)
  const held = debug.usedBy(emp.id).find((x) => (a.device ? x.device === a.device || kindOf(x)?.name === a.device : debug.kindOk(kindOf(x)?.kind ?? '', a.kind ?? 'android')))
  const want = held ? { machine: held.machine, device: held.device } : { machine: a.machine, device: a.device, kind: a.kind ?? 'android' }
  const r = debug.use(emp, { ...want, task: a.task })
  if (!r.ok) return fail(r.error)
  // 模拟器还关着：先开（大约半分钟）
  if (r.device.kind === 'android-emulator' && r.device.state === 'off') {
    const s = await debug.run(r.machine.id, 'emulator.start', { avd: r.device.id.replace(/^avd:/, '') }, { device: r.device.id, emp, timeoutMs: 240_000 })
    if (!s.ok) { debug.release(r.machine.id, r.device.id, emp.id, '模拟器没开起来'); return fail(`模拟器没开起来：${s.error ?? ''}`) }
  }
  return { m: r.machine, d: r.device }
}
async function debugUse(emp: Employee, a: any): Promise<ToolResult> {
  const t = await debugTake(emp, { device: a.device, kind: a.kind, task: a.task, machine: a.machine })
  if ('text' in t) return t
  return ok(`给你了：「${t.m.name}」上的「${t.d.name}」${t.d.w && t.d.h ? `（${t.d.w}×${t.d.h}，坐标按这个）` : ''}。${t.d.kind.startsWith('android') ? '接着 debug_device（install / launch / screenshot / tap…）' : '接着 debug_browser'}；用完 debug_release，${debug.config().idleMin} 分钟不动也会自动让出`)
}
function debugRelease(emp: Employee, a: any): ToolResult {
  const mine = debug.usedBy(emp.id).filter((x) => !a.device || x.device === a.device || debug.machine(x.machine)?.devices.find((d) => d.id === x.device)?.name === a.device)
  if (!mine.length) return ok('你没拿着调试机的设备')
  for (const x of mine) debug.release(x.machine, x.device, emp.id, '用完了')
  return ok(`放掉了 ${mine.length} 台，排队的接着用`)
}
const DEV_OPS: Record<string, string> = { install: 'install', launch: 'launch', stop: 'stop', clear: 'clear', uninstall: 'uninstall', screenshot: 'screenshot', tap: 'tap', swipe: 'swipe', longpress: 'longpress', text: 'text', key: 'key', ui: 'ui', logs: 'logs', perf: 'perf', record: 'record', emulator_start: 'emulator.start', emulator_stop: 'emulator.stop' }
const LABEL: Record<string, (a: any) => string> = {
  install: () => '装好', launch: (a) => `启动 ${a.package ?? ''}`, stop: () => '停掉应用', clear: () => '清数据', uninstall: () => '卸载', screenshot: () => '截屏',
  tap: (a) => `点 (${a.x}, ${a.y})`, swipe: (a) => `滑动 (${a.x1},${a.y1})→(${a.x2},${a.y2})`, longpress: (a) => `长按 (${a.x}, ${a.y})`, text: (a) => `输入「${String(a.text ?? '').slice(0, 12)}」`,
  key: (a) => ({ back: '返回', home: '主页', enter: '回车', recents: '最近任务' } as Record<string, string>)[a.key] ?? a.key, ui: () => '读界面', logs: () => '抓日志', perf: () => '看性能', record: (a) => `录屏 ${a.sec ?? 10} 秒`,
  flash: () => '烧固件', monitor: (a) => `读串口 ${a.sec ?? 10} 秒`, emulator_start: () => '开模拟器', emulator_stop: () => '关模拟器', open: (a) => `打开 ${String(a.url ?? '').slice(0, 40)}`, click: (a) => (a.selector ? `点 ${a.selector}` : `点 (${a.x}, ${a.y})`), type: (a) => `输入「${String(a.text ?? '').slice(0, 12)}」`, scroll: () => '滚动', eval: () => '读页面', console: () => '看控制台', network: () => '看请求', close: () => '关窗口',
}
async function debugDevice(emp: Employee, a: any): Promise<ToolResult> {
  const op = DEV_OPS[String(a.action ?? '')]
  if (!op) return fail('action 不对（看工具说明）')
  const need = (...ks: string[]) => ks.filter((k) => a[k] === undefined || a[k] === '')
  const miss = ({ tap: ['x', 'y'], longpress: ['x', 'y'], swipe: ['x1', 'y1', 'x2', 'y2'], text: ['text'], key: ['key'], launch: ['package'], stop: ['package'], clear: ['package'], uninstall: ['package'] } as Record<string, string[]>)[a.action]
  if (miss && need(...miss).length) return fail(`${a.action} 要给 ${need(...miss).join('、')}`)
  const ios = a.platform === 'ios'
  if (ios && a.action === 'key' && !['home', 'enter'].includes(String(a.key))) return fail('iPhone 没有返回键 / 最近任务键：用 swipe 代替（从屏幕左边缘往右滑 = 返回）')
  if (ios && ['clear', 'ui', 'perf', 'emulator_start', 'emulator_stop'].includes(a.action)) return fail(`iPhone 上还没有 ${a.action}（第二期先做装包、启动、截屏、点击、日志、录屏）`)
  const t = await debugTake(emp, { device: a.device, kind: ios ? 'ios' : 'android', task: a.task })
  if ('text' in t) return t
  const args: Record<string, unknown> = {}
  for (const k of ['x', 'y', 'x1', 'y1', 'x2', 'y2', 'ms', 'text', 'key', 'since', 'grep', 'sec', 'package']) if (a[k] !== undefined) args[k] = a[k]
  if (a.action === 'install') {
    // 包：员工工作目录里的 apk，或者项目「安装包」里那一格
    let src: string | undefined
    let name = 'app.apk'
    if (a.built) {
      const b = debug.builtOf(t.m.id, emp.workspace)
      const f = b?.files.find((x) => (ios ? /\.(ipa|app\.zip|app)$/i : /\.(apk|aab)$/i).test(x.name)) ?? b?.files[0]
      if (!f) return fail('这台调试机还没给你的项目编过包（build_try 在调试机上编一次）')
      args.fileId = f.fileId; args.replace = true; delete args.package
      name = f.name
    } else if (a.package && /^\w+:\w+$/.test(String(a.package))) {
      const [pf, ch] = String(a.package).split(':')
      const x = packages.list(emp.workspace).find((p) => p.platform === pf && p.channel === ch)
      if (!x) return fail(`项目「安装包」里没有 ${a.package}（package_list 看）`)
      src = packages.fileOf(x); name = x.file
    } else if (a.path) {
      try { const got = await packages.pullFromHost(runner.hostOf(emp), path.posix.resolve(String(a.path)), 2 * 1024 ** 3); src = got.tmp; name = path.basename(String(a.path)) } catch (e) { return fail(`读不到这个包：${(e as Error).message}`) }
    } else return fail('install 要给 path（工作目录里的 apk）或 package（比如 android:test）')
    if (!a.built) { args.fileId = debug.offerFile(src!, name); args.replace = true; delete args.package }
  }
  const timeoutMs = ({ install: 900_000, 'emulator.start': 240_000, record: 90_000 } as Record<string, number>)[op] ?? 60_000
  debug.touch(t.m.id, t.d.id, emp.id)
  const r = await debug.run(t.m.id, op, args, { device: t.d.id, emp, timeoutMs })
  debug.touch(t.m.id, t.d.id, emp.id)
  return debugReply(emp, t.m, t.d, a.action, a, r)
}
async function debugBrowser(emp: Employee, a: any): Promise<ToolResult> {
  const act = String(a.action ?? '')
  if (!['open', 'click', 'type', 'scroll', 'eval', 'console', 'network', 'screenshot', 'close'].includes(act)) return fail('action 不对（看工具说明）')
  if (act === 'open' && !/^https?:\/\//.test(String(a.url ?? ''))) return fail('open 要给 http(s) 地址')
  const kind = a.browser === 'safari' ? 'safari' : 'chrome'
  const t = await debugTake(emp, { device: `browser:${kind}`, kind, task: a.task })
  if ('text' in t) return t
  const args: Record<string, unknown> = {}
  for (const k of ['url', 'width', 'height', 'mobile', 'selector', 'x', 'y', 'dy', 'text', 'js']) if (a[k] !== undefined) args[k] = a[k]
  debug.touch(t.m.id, t.d.id, emp.id)
  const r = await debug.run(t.m.id, `browser.${act}`, args, { device: t.d.id, emp, timeoutMs: 60_000 })
  if (act === 'close') debug.release(t.m.id, t.d.id, emp.id, '关了窗口')
  return debugReply(emp, t.m, t.d, act, a, r)
}
/** 员工工作目录里的文件 / 这台最近编出来的包 → 给 Mac 的 fileId */
async function debugFileArg(emp: Employee, m: debug.Machine, a: { built?: boolean; path?: string }, re: RegExp, what: string): Promise<string | ToolResult> {
  if (a.built) {
    const b = debug.builtOf(m.id, emp.workspace)
    const f = b?.files.find((x) => re.test(x.name))
    if (!f) return fail(`这台调试机还没给你的项目编过${what}（build_try 在调试机上编一次）`)
    return f.fileId
  }
  if (!a.path) return fail(`给 built: true（这台刚编的${what}）或 path（工作目录里的文件）`)
  try { const got = await packages.pullFromHost(runner.hostOf(emp), path.posix.resolve(String(a.path)), 2 * 1024 ** 3); return debug.offerFile(got.tmp, path.basename(String(a.path))) } catch (e) { return fail(`读不到这个文件：${(e as Error).message}`) }
}
async function debugTestflight(run: Run, emp: Employee, a: any): Promise<ToolResult> {
  const c = findCred(a.credential)
  if (!c || c.group !== '签名证书' || certType(c.id) !== 'asc') return fail('要一个「App Store Connect API Key」凭证（签名证书里；没有就 request_credential group=签名证书 kind=App Store Connect API Key）')
  const blocked = credBlock(emp, c.id, '传 TestFlight'); if (blocked) return fail(blocked)
  let m: debug.Machine
  try { m = debug.buildMachine() } catch (e) { return fail((e as Error).message) }
  const fileId = await debugFileArg(emp, m, a, /\.ipa$/i, ' ipa')
  if (typeof fileId !== 'string') return fileId
  const yes = await confirmCard(run, emp, { title: `把 iOS 包传到 TestFlight`, detail: `${a.note ? `${a.note}\n` : ''}用「${c.name}」，在调试机「${m.name}」上传`, why: '传给苹果，测试员会收到新版本', scope: { key: `tf:${c.id}`, label: `用「${c.name}」传 TestFlight` } })
  if (!yes) return fail('主人没同意')
  const r = await debug.run(m.id, 'testflight.upload', { fileId }, { emp, secretCred: c.id, timeoutMs: 40 * 60_000 })
  audit({ via: emp.name, action: 'debug.testflight', target: `${m.name} · ${c.name}`, level: '写', result: r.ok ? '成功' : '失败', how: '主人同意后传' })
  return r.ok ? ok(`${r.text ?? '传好了'}（苹果那边处理要一会儿，好了 TestFlight 里就有）`) : fail(r.error ?? '没传上去')
}
async function debugMiniprogram(run: Run, emp: Employee, a: any): Promise<ToolResult> {
  const act = String(a.action ?? '')
  if (!['preview', 'upload', 'test'].includes(act)) return fail('action：preview / upload / test')
  const c = findCred(a.credential)
  if (!c || c.kind !== '微信小程序') return fail('要一个「微信小程序」凭证（凭证 → 其它 → 微信小程序；有 AppID，上传还要代码上传密钥）')
  const blocked = credBlock(emp, c.id, '小程序'); if (blocked) return fail(blocked)
  const w = emp.workspace ? get<Workspace>('workspaces', emp.workspace) : undefined
  if (!w?.repo) return fail('你的项目没有仓库地址，调试机拉不了代码')
  if (act === 'upload' && !/^\d+\.\d+\.\d+$/.test(String(a.version ?? ''))) return fail('upload 要给 version（比如 1.2.3）')
  let m: debug.Machine
  try { m = debug.buildMachine() } catch (e) { return fail((e as Error).message) }
  if (act === 'upload') {
    const yes = await confirmCard(run, emp, { title: `上传小程序 ${a.version}（开发版）`, detail: `${c.name}（${c.meta?.appid ?? ''}）\n${a.desc ?? ''}`, why: '传到微信后台成为开发版，提审、发布还在微信后台点', scope: { key: `mp:${c.id}`, label: `上传小程序「${c.name}」` } })
    if (!yes) return fail('主人没同意')
  }
  const args = { action: act, repo: w.repo, commit: String(a.commit || w.branch), project: w.id, projectName: w.name, appid: c.meta?.appid ?? '', ...(a.dir ? { dir: String(a.dir) } : {}), ...(a.version ? { version: String(a.version) } : {}), ...(a.desc ? { desc: String(a.desc).slice(0, 500) } : {}), ...(a.cmd ? { cmd: String(a.cmd).slice(0, 500) } : {}) }
  let buf = ''
  // 小程序单独一条队（不跟编译抢；和 Mac 端一致）
  const r = await debug.buildQueued(`${m.id}|mp`, () => {}, () => debug.run(m.id, `miniprogram.${act}`, args, { emp, gitCred: w.credential, secretCred: c.id, timeoutMs: 30 * 60_000, onLog: (t) => { buf = (buf + t).slice(-8000) } }))
  audit({ via: emp.name, action: `debug.miniprogram.${act}`, target: `${m.name} · ${c.name}`, level: act === 'upload' ? '写' : '读', result: r.ok ? '成功' : '失败', how: act === 'upload' ? `主人同意后上传 ${a.version}` : act })
  if (!r.ok) return fail(`${r.error ?? '没做成'}${buf ? `\n${buf.trim().split('\n').slice(-20).join('\n')}` : ''}`)
  // 预览二维码：也发到聊天里给主人扫
  const qr = r.images?.[0]
  if (qr) {
    const id = uid('f')
    try { fs.writeFileSync(path.join(cfg.data, 'files', id), Buffer.from(qr.b64, 'base64')); empSays(emp.id, { kind: 'file', file: { name: '小程序预览.png', size: fmtSize(Math.round(qr.b64.length * 0.75)), ext: 'PNG', image: true, url: `api/files/${id}?name=${encodeURIComponent('小程序预览.png')}` } }, '[图片] 小程序预览码') } catch { /* 存不下就只给员工 */ }
  }
  return { text: `${r.text ?? '好了'}${qr ? '\n（预览码已经发到聊天，主人用微信扫）' : ''}${act === 'test' && buf ? `\n${buf.trim().split('\n').slice(-40).join('\n')}` : ''}`, images: qr ? [{ data: qr.b64, mimeType: 'image/png' }] : undefined }
}
async function debugHw(emp: Employee, a: any): Promise<ToolResult> {
  const act = String(a.action ?? '')
  if (!['ports', 'flash', 'monitor', 'ble_scan'].includes(act)) return fail('action：ports / flash / monitor / ble_scan')
  if (act === 'ports' || act === 'ble_scan') {
    let m: debug.Machine | undefined = debug.listMachines().find((x) => x.online)
    if (!m) return fail('没有在线的调试机')
    if (!m.allow.control) return fail(`主人没打开「${m.name}」的「允许员工控制」`)
    const r = await debug.run(m.id, act === 'ports' ? 'serial.list' : 'ble.scan', act === 'ble_scan' ? { sec: Math.min(30, Math.max(2, Number(a.sec) || 8)) } : {}, { emp, timeoutMs: 60_000 })
    return r.ok ? ok(`${r.text ?? ''}${r.data ? `\n${JSON.stringify(r.data, null, 1).slice(0, 20_000)}` : ''}`) : fail(r.error ?? '没做成')
  }
  const t = await debugTake(emp, { device: a.port ? (a.port.startsWith('serial:') ? a.port : `serial:${a.port}`) : undefined, kind: 'serial', task: a.task })
  if ('text' in t) return t
  const args: Record<string, unknown> = { port: t.d.id.replace(/^serial:/, '') }
  if (act === 'flash') {
    const fileId = await debugFileArg(emp, t.m, a, /\.bin$/i, '固件')
    if (typeof fileId !== 'string') return fileId
    Object.assign(args, { fileId, baud: Number(a.baud) || 460800, offset: /^0x[0-9a-f]+$/i.test(String(a.offset ?? '')) ? a.offset : '0x0', ...(a.chip ? { chip: String(a.chip).replace(/[^\w-]/g, '') } : {}) })
  } else Object.assign(args, { baud: Number(a.baud) || 115200, sec: Math.min(60, Math.max(1, Number(a.sec) || 10)), ...(a.reset ? { reset: true } : {}), ...(a.grep ? { grep: String(a.grep).slice(0, 200) } : {}) })
  debug.touch(t.m.id, t.d.id, emp.id)
  const r = await debug.run(t.m.id, act === 'flash' ? 'esp.flash' : 'serial.read', args, { device: t.d.id, emp, timeoutMs: act === 'flash' ? 10 * 60_000 : 90_000 })
  debug.touch(t.m.id, t.d.id, emp.id)
  return debugReply(emp, t.m, t.d, act, a, r)
}

/** 结果交给员工（截图作为图片给它看）、记进聊天里的调试卡片 */
function debugReply(emp: Employee, m: debug.Machine, d: debug.DebugDevice, action: string, a: any, r: debug.TaskResult): ToolResult {
  const img = r.images?.[0]
  let url: string | undefined
  if (img) {
    const id = uid('f')
    try { fs.writeFileSync(path.join(cfg.data, 'files', id), Buffer.from(img.b64, 'base64')); url = `api/files/${id}?name=${encodeURIComponent(img.name ?? 'screen.jpg')}` } catch { /* 存不下就不放卡片 */ }
  }
  const crash = r.data?.crash ? String(r.data.crash).slice(0, 1200) : undefined
  debugCard(emp, m, d, { op: action, label: (LABEL[action]?.(a) ?? action), ok: r.ok, err: r.ok ? (crash ? crash.split('\n').slice(0, 3).join('\n') : undefined) : r.error, img: url, at: Date.now() })
  if (!r.ok) return { text: r.error ?? '没做成', isError: true }
  // 交回的文件（录屏这类）：放进聊天给主人看
  const sent: string[] = []
  for (const f of (Array.isArray(r.data?.files) ? r.data.files : []) as { fileId: string; name?: string }[]) {
    const src = debug.fileOf(String(f.fileId))
    if (!src) continue
    const id = uid('f')
    const name = String(f.name || src.name)
    try { fs.copyFileSync(src.path, path.join(cfg.data, 'files', id)) } catch { continue }
    const ext = (name.split('.').pop() ?? 'file').toUpperCase().slice(0, 4)
    empSays(emp.id, { kind: 'file', file: { name, size: fmtSize(src.size), ext, image: /^(PNG|JPG|JPEG|GIF|WEBP)$/.test(ext), url: `api/files/${id}?name=${encodeURIComponent(name)}` } }, `[文件] ${name}`)
    sent.push(name)
  }
  const size = img?.w && img?.h ? `\n（截图：原始分辨率 ${img.w}×${img.h}，点的坐标按这个）` : ''
  const data = r.data && Object.keys(r.data).length ? `\n${JSON.stringify(r.data, null, 1).slice(0, 20_000)}` : ''
  return { text: `${r.text ?? '好了'}${size}${data}${sent.length ? `\n（${sent.join('、')} 已经放进聊天给主人看）` : ''}`, images: r.images?.slice(0, 2).map((x) => ({ data: x.b64, mimeType: 'image/jpeg' })) }
}
/** 聊天里一次调试一张卡片：拿着这台设备期间的每一步（截图、说明、出错标红） */
function debugCard(emp: Employee, m: debug.Machine, d: debug.DebugDevice, step: debug.Step) {
  const h = debug.holderOf(m.id, d.id, emp.id)
  const old = h?.card ? getMsg(h.card) : undefined
  if (old?.msg.card && old.msg.card.data.device === d.id) {
    const steps = [...(old.msg.card.data.steps ?? []), step].slice(-40)
    patchMsg(h!.card!, { card: { ...old.msg.card, data: { ...old.msg.card.data, steps, crashes: (old.msg.card.data.crashes ?? 0) + (step.err && step.ok ? 1 : 0), errors: (old.msg.card.data.errors ?? 0) + (step.ok ? 0 : 1), last: step.at } } })
    return
  }
  const card: Card = { id: uid('c'), type: 'debug', v: 1, state: 'open', level: 'info', data: { machine: m.id, machineName: m.name, device: d.id, deviceName: d.name, size: d.w && d.h ? `${d.w}×${d.h}` : '', task: h?.task ?? '', emp: emp.id, steps: [step], crashes: step.err && step.ok ? 1 : 0, errors: step.ok ? 0 : 1, since: step.at, last: step.at }, actions: [{ id: 'debug:stop', label: '停止调试', style: 'ghost' }] }
  const msg = empSays(emp.id, { kind: 'card', card }, `[调试] ${d.name}`)
  if (h) h.card = msg.id
}

// ---------- 少确认（trust.ts） ----------
async function lessConfirm(run: Run, emp: Employee, a: { action?: string; key?: string }): Promise<ToolResult> {
  const e = get<Employee>('employees', emp.id) ?? emp
  const status = (x: Employee) => ok(JSON.stringify({ on: !!x.lessAsk, approval: x.approval, letThrough: trust.grantsOf(x).map((g) => ({ key: g.key, kind: g.label, left: trust.leftText(g.until) })) }, null, 1))
  switch (a.action) {
    case 'status': return status(e)
    case 'on': {
      if (e.lessAsk) return ok('已经开着')
      const yes = await confirmCard(run, emp, { title: `让「${e.name}」少确认`, detail: `开发 / 测试环境：跑命令、改文件、改数据、发布直接做（审核方式变成「自动」）\n生产：照样问你，卡片上多一个「同意，${trust.TRUST_TEXT}内同类不再问」\n删库、强推、删很浅的目录这类明显危险的，和放宽安全的，照样每次问`, why: '这一步放宽了安全，只能你本人定；以后在员工资料「少确认」一点就关', danger: true })
      if (!yes) return fail('主人没同意')
      const next = trust.setLess(e, true)
      put('employees', next); emit({ t: 'put', coll: 'employees', item: next })
      audit({ via: emp.name, action: 'employee.lessAsk', target: e.name, level: '写', result: '成功', how: '主人本人确认后打开少确认' })
      return ok('少确认已打开')
    }
    case 'off': {
      const next = trust.setLess(e, false)
      put('employees', next); emit({ t: 'put', coll: 'employees', item: next })
      audit({ via: emp.name, action: 'employee.lessAsk', target: e.name, level: '写', result: '成功', how: '员工关掉少确认' })
      return ok('少确认已关掉，放过的也全收回了（审核方式没动）')
    }
    case 'revoke': {
      trust.revoke(e.id, a.key ? String(a.key) : undefined)
      return ok(a.key ? '收回了这一条' : '全部收回了')
    }
    default: return fail('action：status / on / off / revoke')
  }
}

// ---------- 转给别的员工 ----------
function delegate(from: Employee, a: { employee?: string; message?: string }): ToolResult {
  const k = String(a.employee ?? '')
  const to = all<Employee>('employees').find((e) => e.id === k || e.name === k) ?? all<Employee>('employees').find((e) => e.role === k)
  if (!to) return fail('没有这个员工（用 list_employees 看）')
  if (to.id === from.id) return fail('不能转给自己')
  const msg = String(a.message ?? '').trim()
  const s = sessionFor(to.id)
  const who = (e: Employee) => `${e.name}${e.role ? `（${e.role}）` : ''}`
  system(s.id, `「${who(from)}」转来：${msg.slice(0, 200)}`)
  patchSession(s.id, { last: `「${from.name}」转来的活`, unread: 1 })
  runner.send(to.id, `「${who(from)}」转给你的活：\n\n${msg}\n\n做完如果「${from.name}」需要结果，用 delegate 转回给它（employee 写它的名字「${from.name}」或 id ${from.id}）。`)
  addMsg(sessionFor(from.id).id, { from: 'system', kind: 'system', text: `已转给「${who(to)}」` })
  return ok(`已转给「${who(to)}」，它开始做了`)
}
