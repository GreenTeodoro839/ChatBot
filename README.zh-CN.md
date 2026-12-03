# ChatBot

[![CI](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml/badge.svg)](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml)

[English](README.md) | 简体中文

自托管的多模型聊天站。界面来自 DeepSeek 开源的 [chat-demo](https://github.com/deepseek-ai/chat-demo)，后端自己写：口令登录，聊天记录存在服务器上，模型能联网搜索，也能在对话专属的 Docker 沙箱里跑代码处理文件。

> 这个站只给自己信任的人用：沙箱默认联网，也不防提示词注入。上线前请读一遍[安全须知](#安全须知)。

## 功能

- **多家模型供应商**。按接口协议接入（Anthropic Messages、OpenAI Chat Completions 和 Responses、Google Gemini 等），密钥只放在服务器上。
- **流式回答**，深度思考有多档可调，随时可以停止。
- **联网搜索和读网页**，沿用 chat-demo 的搜索步骤、来源面板和引用角标。搜索和读网页各有两种后端可选。
- **文件处理**。需要运行代码时（统计计算、画图、处理 PDF 或 Office 文件这类事），模型在这个对话专属的 Docker 沙箱里跑命令，用 Python 或 Node 处理上传的文件。命令和输出在回答里可见，产出的文件可以下载，生成的图片直接显示。简单的文本附件直接读进上下文，不启动沙箱。
- **聊天记录存在服务器**。换一台设备登录就能接着聊；关掉浏览器，正在生成的回答照常跑完。每个对话有自己的地址 `/s/<会话 id>`。
- **手动记忆**。在设置里写几条关于自己的信息，每个对话都会带上。
- **对话管理**。编辑提问、重新生成、切换消息分支、重命名和删除会话、历史导入导出。
- **界面**。简体中文和英文、浅色和深色主题、移动端布局、Markdown、代码高亮、KaTeX 公式和 Mermaid 图表。

## 工作方式

```text
浏览器（chat-demo 的前端）
  │ 同源 /api/*：登录、读会话、用户操作、附件、SSE 流
  ▼
后端（Node.js 26 原生运行 TypeScript，不打包）
  ├ 模型层   多家供应商，流式调用
  ├ 工具循环 调模型 → 执行工具 → 回传结果 → 直到给出回答；一轮在后端跑完
  ├ 联网     web_search / web_fetch
  ├ 沙箱     每个对话一个 Docker 容器：bash、list_dir、read_file、write_file
  ├ 记忆     设置里手写的几条，每轮请求时放进系统提示词
  └ 存储     SQLite 存会话，文件系统存附件
```

API 密钥只在后端进程里使用，不下发到浏览器，也不进沙箱。

## 准备

- [Node.js](https://nodejs.org/) 26
- [pnpm](https://pnpm.io/)
- [Docker](https://docs.docker.com/engine/install/)：给沙箱用。跑后端的用户要能执行 `docker`。在 Docker Engine 29.9 上验证过，其他容器运行时没有试过；不需要 Compose。

## 运行

```sh
git clone https://github.com/GreenTeodoro839/ChatBot.git
cd ChatBot
pnpm install
pnpm build

pnpm sandbox:pull     # 拉取沙箱镜像，见「沙箱」
cp server/config.example.yaml server/config.local.yaml
```

编辑 `server/config.local.yaml`：改登录口令，至少配一个模型供应商和密钥。然后：

```sh
pnpm start
```

打开 <http://127.0.0.1:8790>，用配置里的口令登录。

## 配置

配置只有一个 YAML 文件，每一项的说明和写法见 [`server/config.example.yaml`](server/config.example.yaml)。默认读 `server/config.local.yaml`，也可以用 `--config <路径>` 或环境变量 `CHATBOT_CONFIG` 指定别的文件。配置里的相对路径按配置文件所在的目录解析。

| 配置节      | 内容                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| `listen`    | 监听地址和端口                                                                                                   |
| `dataDir`   | 运行数据目录，见[数据与备份](#数据与备份)                                                                        |
| `staticDir` | 前端构建产物目录。不写时后端只提供 `/api`，模板里是 `dist/`                                                      |
| `auth`      | 登录口令，`password`、`passwordFile`、`passwordEnv` 三选一。整节不写表示不需要登录                               |
| `providers` | 模型供应商：接口协议、地址、密钥和模型列表                                                                       |
| `search`    | 联网搜索的后端和密钥。不写就不提供联网                                                                           |
| `fetch`     | 读网页的后端。不写时用 DeepSeek 的接口，密钥沿用 `search` 的；搜索用的不是 DeepSeek 的密钥时，要在这里单独给一个 |
| `sandbox`   | 沙箱镜像和资源上限，见「沙箱」                                                                                   |
| `limits`    | 单次回答的输出上限、一轮最多调用多少次模型（默认 32）、上游多久没有输出就中止（默认 10 分钟）                    |
| `title`     | 自动会话标题用的模型。不写时只用首条提问的第一行；写了就在首轮结束后生成一次，失败或超时保留临时标题             |

几点约定：

- **密钥三选一**：`apiKey` 把密钥直接写在配置里，`apiKeyFile` 读文件，`apiKeyEnv` 读环境变量。只能写一个，写了不止一个时后端拒绝启动。用 `apiKey` 时密钥就在配置文件里，注意保管这个文件。`server/config.local.yaml` 已经在 git 的忽略列表里。
- **供应商名和模型名**。前端按名字识别模型，所以供应商名在全部供应商里唯一，同一个供应商里的模型名也要唯一；重名时后端报错退出。
- **`compat`**。经网关或局域网代理接入的模型，pi-ai 可能猜不准它的兼容性，表现为关不掉思考，或者请求里多出网关不认的字段。供应商和单个模型都可以写一段 `compat`，原样交给 pi-ai 纠正。

## 部署

长期运行时交给 systemd。仓库里有现成的单元文件 [`deploy/chatbot.service`](deploy/chatbot.service)，按注释改用户、目录和 `node` 的路径，然后：

```sh
sudo cp deploy/chatbot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now chatbot
journalctl -u chatbot -f
```

运行前确认三件事：`pnpm install` 和 `pnpm build` 已经做过，沙箱镜像已经拉取，`dataDir` 对运行服务的用户可写。部署在服务器上时，建议把 `dataDir` 指到仓库以外的目录（例如 `/var/lib/chatbot`），更新代码时不会和数据混在一起。

### 反向代理和 HTTPS

登录状态通过 Cookie 传递，对外使用时放在 HTTPS 后面。以 nginx 为例：

```nginx
location / {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;

    # 回答是流式输出的：关掉缓冲，并把读超时调长，否则会被攒成一整块或被掐断
    proxy_buffering off;
    proxy_read_timeout 600s;

    # 附件上传走请求体，后端的上限是 64 MB
    client_max_body_size 64m;
}
```

- `Host` 要原样传过去，端口也要带上（所以用 `$http_host`）。后端用它核对写操作的 `Origin`，对不上的请求返回 403。
- 有了 `X-Forwarded-Proto: https`，登录 Cookie 就会带上 `Secure`。
- 登录限速按连接的来源地址计数（10 分钟内最多失败 10 次）。放在反向代理后面时，所有登录都来自代理的地址，这个计数是全站共用的。

## 沙箱

模型第一次需要运行代码时，后端为当前对话启动一个容器。容器里是 Python 3.13（numpy、pandas、matplotlib、openpyxl、pypdf、python-docx、python-pptx、pillow 等）、Node 22 和常用的命令行工具（curl、git、jq、poppler、ImageMagick 等），带中文字体。上传的附件在 `uploads/` 里只读，模型按提示把产出放进 `output/`；这一轮里新写入或改动的文件都会列在回答下面，可以下载。闲置 30 分钟后容器停掉但不删除，下次用时再启动，里面 `pip install` 装的东西还在。

Dockerfile 在 [`sandbox/`](sandbox/Dockerfile)。每次推送到 `main` 并且 CI 的检查通过后，CI 从它构建镜像并发布到 `ghcr.io/greenteodoro839/chatbot-sandbox`（`linux/amd64` 和 `linux/arm64`）；推 git 标签时也发布。仓库里不放预先构建好的镜像。

```sh
pnpm sandbox:pull      # 从 ghcr 拉取 :latest，打上后端使用的名字 chatbot-sandbox:local
pnpm sandbox:build     # 自己构建，适合改了 Dockerfile 或 tools.py 的时候
```

- **镜像名和版本**。后端默认用 `chatbot-sandbox:local`，要用别的名字或固定的版本时在配置的 `sandbox.image` 里写，例如 `ghcr.io/greenteodoro839/chatbot-sandbox:sha-1a2b3c4`。镜像的标签：`latest` 跟着 `main`，每个发布过的提交有 `sha-<七位哈希>`，推 git 标签时再加一个同名的。更新代码之后记得重新拉取。
- **换镜像站**。自己构建时可以用构建参数 `BASE_IMAGE`、`NODE_IMAGE` 和 `PIP_INDEX_URL`：

  ```sh
  docker build -t chatbot-sandbox:local \
    --build-arg BASE_IMAGE=<python:3.13-slim 的镜像> \
    --build-arg NODE_IMAGE=<node:22-slim 的镜像> \
    --build-arg PIP_INDEX_URL=<pip 源> sandbox
  ```

- **资源上限**。默认不限内存和 CPU，进程数上限 1024。要收紧时在配置里写 `sandbox.memoryMb`、`sandbox.cpus` 和 `sandbox.pidsLimit`。
- **改镜像**。`sandbox/tools.py` 是后端读写工作区用的工具，它的子命令和退出码是后端和镜像之间的约定，改它要连后端一起改。其余的包和工具随便加，加完 `pnpm sandbox:build`。
- **已有容器不会自动更新**。容器只在不存在时才创建，换了镜像或者改了资源上限，已有的容器还是创建时的样子，直到它的对话被删除。要马上生效，就删掉对应的容器（名字是 `chatbot-sb-<会话 id>`），下次用到时后端按新的镜像重建，工作区里的文件不受影响。

## 数据与备份

```
<数据目录>/users/default/
  chat.db                会话（SQLite）
  files/<文件 id>/       附件原件
  workspaces/<会话 id>/  沙箱工作区：files/ 沙箱可写，uploads/ 是上传的文件，只读
  memory/memory.json     记忆
```

现在只有一个默认用户，没有账号体系。

会话库用的是 SQLite 的 WAL 模式，刚写入的数据可能还在旁边的 `-wal` 文件里，所以运行中直接拷 `chat.db` 拿到的可能是不完整的副本。备份有两种做法：

- **停服务**，拷走整个数据目录。这是完整的备份。
- **不停服务**，用 `VACUUM INTO` 导出一份一致的 `chat.db`，再把 `files/`、`memory/` 和 `workspaces/` 直接拷走。它们是普通文件，拷贝期间有人上传或删除附件的话，副本可能对不上：

  ```sh
  sqlite3 <数据目录>/users/default/chat.db "VACUUM INTO '/备份路径/chat.db'"
  ```

## 安全须知

- **只给信任的人用。** 只有一个共享口令，所有人看到的是同一份对话和记忆。
- **沙箱默认联网**，`pip install`、`curl` 开箱能用，也能访问你所在的局域网。没有联网开关；需要隔离时自己加一条 Docker 网络规则。
- **不防提示词注入。** 网页内容可能诱导模型跑出不该跑的命令，这是已知并接受的风险，隔离只靠容器。
- **用普通用户运行后端。** 沙箱里的命令以后端进程的 uid 执行，用 root 运行就失去了这一层。
- **密钥不离开后端。** 不下发到浏览器，不写日志，不进沙箱和它的环境变量。

## 开发

| 命令                 | 用途                                         |
| -------------------- | -------------------------------------------- |
| `pnpm dev`           | 前端开发服务器（8090）加后端（8790），热重载 |
| `pnpm build`         | 构建前端到 `dist/`                           |
| `pnpm start`         | 启动后端，同时提供 `dist/` 和 `/api`         |
| `pnpm type`          | TypeScript 类型检查                          |
| `pnpm lint`          | oxlint                                       |
| `pnpm format`        | oxfmt 格式化                                 |
| `pnpm test`          | 后端的单元测试和集成测试（`node --test`）    |
| `pnpm sandbox:pull`  | 拉取 CI 发布的沙箱镜像                       |
| `pnpm sandbox:build` | 本地构建沙箱镜像                             |

`pnpm test` 里，`tools.py` 的单元测试需要 `PATH` 里有 `python3`；沙箱的集成测试用真实的 Docker，需要本机能执行 `docker`，并且有 `chatbot-sandbox:local` 这个镜像。缺了对应的条件，这些测试会跳过。CI 在推送到 `main`、推标签和提 PR 时跑类型检查、lint、构建和全部测试（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）。

```text
src/        前端（React 18、zustand、rspack），在 chat-demo 基础上改造
shared/     前后端共用的协议类型和纯函数
server/     后端
sandbox/    沙箱镜像的 Dockerfile 和 tools.py
deploy/     systemd 单元示例
doc/        设计文档（中文），从 doc/README.md 读起
```

## 许可证

[MIT](LICENSE)。本项目基于 [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)（MIT）改造，保留了它的界面和大部分前端代码；联网搜索、读网页和沙箱工具的一部分做法取自 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）。
