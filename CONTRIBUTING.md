# Contributing

[中文](#参与贡献)

Thanks for wanting to improve Opero!

## How this repository works

**This GitHub repository is a read-only mirror.** Development happens in a separate main repository; this one is synced from it automatically about once an hour (as a single squashed commit per sync). Anything merged directly on GitHub would be overwritten by the next sync — so pull requests are **not merged here**. Instead:

1. Open an issue or a pull request here as usual.
2. A maintainer reviews it and applies the change in the main repository, crediting you with a `Co-authored-by:` line.
3. After the next sync the change appears here, and the pull request is closed with a note that it has been merged.

Security problems: please don't use issues or PRs — see [SECURITY.md](SECURITY.md).

## Before you start

- Bigger changes: open an issue first so we can agree on the approach.
- Read [docs/设计.md](docs/设计.md) (design and APIs) and the rules in [docs/规范/](docs/规范/) — especially [界面.md](docs/规范/界面.md) for UI work.
- One topic per pull request.

## Development

| Part | Where | Run | Check |
|---|---|---|---|
| Server | `code/server` (Node 22, runs TypeScript directly, SQLite) | `npm install && npm start` | `npm run typecheck && npm test` |
| Web | `code/web` (React + Vite) | `npm install && npm run dev` | `npx tsc --noEmit -p . && npx vite build` |
| Android | `code/android` (Kotlin, a shell around the mobile web UI) | see [code/android/README.md](code/android/README.md) | — |

More: [code/server/README.md](code/server/README.md), [code/web/README.md](code/web/README.md), [docs/多端架构.md](docs/多端架构.md), [docs/api/](docs/api/).

Conventions:

- **UI text is written in Simplified Chinese** (the source language). After changing UI text run `cd code/web && node scripts/i18n-extract.mjs`, then add the translations in `code/web/src/i18n/locales/` (English, 繁體中文, 日本語, Deutsch, Français, العربية).
- Server changes come with tests (`code/server/src/*.test.ts`, `node:test`).
- Keep comments short and explain *why*.
- Never commit keys, tokens, passwords or `.env` files. Use example values (`example.com`, `203.0.113.x`, made-up company names) in demos and tests.
- Commit messages in English, imperative mood (`fix(server): …`, `feat(web): …`).

By contributing you agree that your contribution is licensed under the project's [LICENSE](LICENSE).

---

# 参与贡献

[English](#contributing)

谢谢你想让 Opero 更好！

## 这个仓库怎么运作

**这个 GitHub 仓库是只读镜像。** 开发在另一个主仓库里做，这里大约每小时自动同步一次（每次同步压成一个提交）。直接在 GitHub 上合并的东西会被下一次同步覆盖——所以 PR **不在这里合并**，而是：

1. 照常在这里提 issue 或 PR。
2. 维护者看过后在主仓库里把改动做进去，提交里用 `Co-authored-by:` 写上你。
3. 下一次同步后改动出现在这里，PR 会回复「已合入」并关闭。

安全问题请不要提 issue 或 PR，见 [SECURITY.md](SECURITY.md)。

## 开始之前

- 改动比较大的，先开个 issue 把做法说好。
- 先看 [docs/设计.md](docs/设计.md)（设计和接口）和 [docs/规范/](docs/规范/) 里的规矩，做界面尤其看 [界面.md](docs/规范/界面.md)。
- 一个 PR 只做一件事。

## 开发

| 部分 | 在哪 | 跑起来 | 检查 |
|---|---|---|---|
| 后台 | `code/server`（Node 22 直接跑 TypeScript，SQLite） | `npm install && npm start` | `npm run typecheck && npm test` |
| 网页 | `code/web`（React + Vite） | `npm install && npm run dev` | `npx tsc --noEmit -p . && npx vite build` |
| 安卓 | `code/android`（Kotlin，手机版网页的外壳） | 见 [code/android/README.md](code/android/README.md) | — |

更多：[code/server/README.md](code/server/README.md)、[code/web/README.md](code/web/README.md)、[docs/多端架构.md](docs/多端架构.md)、[docs/api/](docs/api/)。

约定：

- **界面文字的源文是简体中文**。改了界面文字跑 `cd code/web && node scripts/i18n-extract.mjs`，再在 `code/web/src/i18n/locales/` 补各语言（English、繁體中文、日本語、Deutsch、Français、العربية）。
- 后台改动带测试（`code/server/src/*.test.ts`，`node:test`）。
- 注释简短，写清楚「为什么」。
- 不要提交密钥、令牌、密码、`.env`。演示数据和测试里用示例值（`example.com`、`203.0.113.x`、虚构的公司名）。
- 提交信息用英文、祈使句（`fix(server): …`、`feat(web): …`）。

提交贡献即表示你同意它按本项目的 [LICENSE](LICENSE) 授权。
