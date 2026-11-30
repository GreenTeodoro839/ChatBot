# 开源、CI 和镜像发布

2026-11-30 开源，仓库是 <https://github.com/GreenTeodoro839/ChatBot>，公开。

## 仓库和远程

- `origin` 指向这个仓库，`upstream` 是 DeepSeek 的 chat-demo。上游的提交历史原样保留，本地的第一个提交接在 v0.1.4（`cdf9617`）后面。
- 工作方式不变：在 `main` 上提交，不 push，见 [AGENTS.md](../../AGENTS.md)。
- 本地有上游的标签 `v0.1.0` 到 `v0.1.4`，没有推上去。它们是 chat-demo 的版本，不是这个项目的。
- README 有两份：`README.md` 是英文，`README.zh-CN.md` 是中文，内容一致，改一份要同步另一份。README 里的每条说法都要能对着代码核实；`fetch` 的默认行为、附件什么时候启动沙箱这两处，第一稿就写错过。

## 工作流

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 在推送到 `main`、推 `v` 开头的标签、提 PR 和手动触发时运行，分两个任务。

| 任务    | 做什么                                                                             | 什么时候跑                                    |
| ------- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| `check` | `pnpm install --frozen-lockfile`、`type`、`lint`、`build`、`sandbox:build`、`test` | 全部触发                                      |
| `image` | 等 `check` 通过后，构建 amd64 和 arm64 两个平台的沙箱镜像，推到 ghcr               | 推送（`main` 或标签），以及从 `main` 手动触发 |

- `check` 和本地提交前要过的检查是同一套，测试用的是 CI 刚构建的 `chatbot-sandbox:local`。`pnpm test` 不依赖 `dist/`。
- `image` 用工作流自带的 `GITHUB_TOKEN` 登录 ghcr，没有另外配置密钥。工作流整体的权限只有 `contents: read`，`packages: write` 只给这一个任务。PR 不发布镜像。
- 同一个引用上的运行按顺序排队（`concurrency` 按 `github.ref` 分组），先推的那次不会后完成、把 `latest` 盖回去。PR 上新的一次运行会取消还在跑的旧运行。
- 构建缓存放在 GitHub Actions 的缓存里（`type=gha`）。
- 用的 action 都按主版本号钉住：`actions/checkout@v6`、`pnpm/action-setup@v6`、`actions/setup-node@v7`、`docker/setup-qemu-action@v4`、`docker/setup-buildx-action@v4`、`docker/login-action@v4`、`docker/build-push-action@v7`。

## 镜像

- 名字是 `ghcr.io/<小写的用户名>/chatbot-sandbox`。用户名取自 `github.repository_owner` 并转成小写，ghcr 不接受大写；fork 之后发到 fork 的人的名下。
- 标签：`latest` 跟着 `main`；每次发布都带一个 `sha-<七位提交哈希>`；推 git 标签时再加一个同名的标签。标签在一个 shell 步骤里算出来，没有用 `docker/metadata-action`。
- 镜像带 OCI 标签（来源仓库、提交哈希、许可证），ghcr 的包页面据此链回仓库。
- 仓库里不放预先构建好的镜像，镜像一律由 CI 从 `sandbox/Dockerfile` 构建。
- 发版本就是推一个 `v` 开头的 git 标签。目前还没有发过版本，`package.json` 里的 `0.1.4` 是从 chat-demo 继承的。

## 第一次发布之后

ghcr 上的包第一次发布后是私有的，要在包的设置页（Danger Zone 里的 Change visibility）改成 Public，别人才能匿名拉取。这一步只能仓库主人在网页上做，改公开之后不能再改回私有。

## 后端怎么用这个镜像

后端默认的镜像名不变，也不自己拉镜像。`pnpm sandbox:pull` 拉下 `latest` 并打上 `chatbot-sandbox:local` 这个名字，细节见 [13-m3-sandbox-files.md](13-m3-sandbox-files.md) 的「沙箱镜像」。
