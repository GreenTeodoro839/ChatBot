# ChatBot

[![CI](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml/badge.svg)](https://github.com/GreenTeodoro839/ChatBot/actions/workflows/ci.yml)

[English](README.md) | 简体中文

自托管的多模型聊天站。界面来自 DeepSeek 开源的 [chat-demo](https://github.com/deepseek-ai/chat-demo)，后端自己写：聊天用户各有一个登录口令，聊天记录存在服务器上，模型能联网搜索，也能在对话专属的 Docker 沙箱里跑代码处理文件，`/admin` 是配置整站的管理后台。

> 这个站只给自己信任的人用：沙箱默认联网，也不防提示词注入。上线前请读一遍[安全须知](#安全须知)。

## 功能

- **多家模型供应商**。按接口协议接入（Anthropic Messages、OpenAI Chat Completions 和 Responses、Google Gemini 等），密钥只放在服务器上。
- **流式回答**，深度思考有多档可调，随时可以停止。
- **联网搜索和读网页**，沿用 chat-demo 的搜索步骤、来源面板和引用角标。搜索和读网页各有两种后端可选。
- **文件处理**。需要运行代码时（统计计算、画图、处理 PDF 或 Office 文件这类事），模型在这个对话专属的 Docker 沙箱里跑命令，用 Python 或 Node 处理上传的文件。命令和输出在回答里可见，产出的文件可以下载，生成的图片直接显示。简单的文本附件直接读进上下文，不启动沙箱。
- **聊天记录存在服务器**。换一台设备登录就能接着聊；关掉浏览器，正在生成的回答照常跑完。每个对话有自己的地址 `/s/<会话 id>`。
- **多人各用各的**。在 `/admin` 的「安全」页添加聊天用户，每人一个口令；登录时填的口令决定是谁，对话、附件、记忆和沙箱按用户分开。一个用户都没加时不需要登录，所有人共用匿名数据。
- **手动记忆**。在设置里写几条关于自己的信息，每个对话都会带上。
- **对话管理**。编辑提问、重新生成、切换消息分支、重命名和删除会话、历史导入导出。
- **管理后台**。`/admin` 有独立口令，用来配置供应商和模型、聊天用户、联网、自动标题和记忆、各类上限以及沙箱；改完立即生效，不用重启。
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
  ├ 管理     /admin：供应商、密钥、聊天用户、联网和沙箱设置；保存配置后在运行中换掉
  └ 存储     SQLite 按用户存会话，文件系统存附件
```

完整的 API 密钥只在后端进程里使用，管理后台只看到掩码；密钥不下发到浏览器，也不进沙箱。

## 准备

- [Docker](https://docs.docker.com/engine/install/)：沙箱和应用镜像都要用。用 Docker 部署时还需要 Compose 插件。在 Docker Engine 29.9 上验证过，其他容器运行时没有试过。
- 从源码运行时需要 [Node.js](https://nodejs.org/) 26 和 [pnpm](https://pnpm.io/)。

## 运行

### A. Docker Compose

```sh
git clone https://github.com/GreenTeodoro839/ChatBot.git
cd ChatBot/deploy
cp .env.example .env     # 可选：设置 ADMIN_PASSWORD、HOST_DATA_DIR、PORT、PUID、PGID
docker compose up -d
```

打开 <http://127.0.0.1:8790/admin>。`ADMIN_PASSWORD` 和 `ADMIN_PASSWORD_FILE` 都没设置时，第一次访问会让你创建管理员口令。至少加一个模型供应商和密钥；需要登录就在「安全」页添加聊天用户，保存后配置立即生效。然后打开 <http://127.0.0.1:8790>。这条路不需要编辑 YAML。

- Compose 用 `ghcr.io/greenteodoro839/chatbot:latest`，除非手动停止，否则自动重启。
- 数据在容器里的 `/data`。Compose 从 `HOST_DATA_DIR` 映射，默认是 `deploy/` 下执行时的 `$PWD/data`；想放到别处就写宿主机的绝对路径。
- 应用镜像把 `CHATBOT_SANDBOX_IMAGE` 设为 `ghcr.io/greenteodoro839/chatbot-sandbox:latest`，`/admin` 的概览页有按钮拉取。
- 沙箱容器通过 `/var/run/docker.sock` 在宿主机上创建，Compose 已经挂载。`PUID` 和 `PGID`（默认 1000）拥有数据目录，并以这个身份在沙箱里执行命令。
- 想用本地代码构建应用镜像，取消 `deploy/docker-compose.yml` 里 `build: ..` 的注释。

### B. 从源码运行

```sh
git clone https://github.com/GreenTeodoro839/ChatBot.git
cd ChatBot
pnpm install
pnpm build

pnpm sandbox:pull     # 拉取沙箱镜像，见「沙箱」
pnpm start
```

打开 <http://127.0.0.1:8790/admin> 直接配置，配置默认保存到 `server/data/config.yaml`。想用 YAML 配置，也可以把 `server/config.example.yaml` 复制成 `server/config.local.yaml`，至少配一个模型供应商和密钥，再重新启动；有这个文件时后端读它。聊天用户不在 YAML 里，启动后在 `/admin` 的「安全」页添加；加过用户后前台才要求登录。

## 配置

启动设置和其余配置是两层。环境变量决定后端在哪监听、文件放在哪；供应商、联网、沙箱这些在 YAML 里，`/admin` 会替你改。启动层是：

| 环境变量                                | 默认值                  | 作用                                                   |
| --------------------------------------- | ----------------------- | ------------------------------------------------------ |
| `CHATBOT_LISTEN`                        | `127.0.0.1:8790`        | 监听地址和端口；覆盖 YAML 的 `listen`                  |
| `CHATBOT_DATA_DIR`                      | `server/data`           | 运行数据目录；覆盖 `dataDir`                           |
| `CHATBOT_STATIC_DIR`                    | 仓库的 `dist/`          | 前端构建产物；空字符串表示不提供前端；覆盖 `staticDir` |
| `CHATBOT_SANDBOX_IMAGE`                 | `chatbot-sandbox:local` | 只在 YAML 没写 `sandbox.image` 时当作默认值            |
| `CHATBOT_HOST_DATA_DIR`                 | 无                      | 宿主机看到的数据目录绝对路径；在 Docker 里跑沙箱时需要 |
| `ADMIN_PASSWORD`、`ADMIN_PASSWORD_FILE` | 无                      | 管理后台口令，不属于 YAML；`ADMIN_PASSWORD` 优先       |

- `CHATBOT_LISTEN`、`CHATBOT_DATA_DIR` 和 `CHATBOT_STATIC_DIR` 会覆盖 YAML 里的同名项。`CHATBOT_SANDBOX_IMAGE` 只是 `sandbox.image` 的默认值，YAML 里写了就以 YAML 为准。
- `CHATBOT_HOST_DATA_DIR` 不是 YAML 配置项。后端跑在容器里时，让宿主机的 Docker 挂载工作区，所以 bind mount 的源路径必须是宿主机路径，不能写成容器里的 `/data`。
- `--config <路径>` 或 `CHATBOT_CONFIG` 显式指定配置文件，文件必须存在。这种模式下其他启动覆盖都不生效，只有 `CHATBOT_HOST_DATA_DIR` 仍然读取。
- 其余情况：没有设置 `CHATBOT_DATA_DIR` 且存在 `server/config.local.yaml` 时读它；否则读 `<dataDir>/config.yaml`。两个都不存在时以空配置启动，第一次在 `/admin` 保存时写入 `<dataDir>/config.yaml`。
- YAML 里的相对路径按配置文件所在的目录解析。
- `pnpm config:check` 校验启动配置并打印摘要，包含登录用户数，不打印密钥、口令和哈希；合法退出 0，配置错误退出 1。

Docker 应用镜像自己设置了 `CHATBOT_LISTEN`、`CHATBOT_DATA_DIR` 和 `CHATBOT_STATIC_DIR` 的容器路径，`CHATBOT_SANDBOX_IMAGE` 指向发布的沙箱镜像；上面这些默认值适用于源码安装。

每一项的说明和写法见 [`server/config.example.yaml`](server/config.example.yaml)。YAML 的各节：

| 配置节      | 内容                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| `listen`    | 监听地址和端口                                                                                                   |
| `dataDir`   | 运行数据目录，见[数据与备份](#数据与备份)                                                                        |
| `staticDir` | 前端构建产物目录。不写时不提供前端，模板里是 `dist/`                                                             |
| `providers` | 模型供应商：接口协议、地址、密钥和模型列表                                                                       |
| `search`    | 联网搜索的后端和密钥。不写就不提供联网                                                                           |
| `fetch`     | 读网页的后端。不写时用 DeepSeek 的接口，密钥沿用 `search` 的；搜索用的不是 DeepSeek 的密钥时，要在这里单独给一个 |
| `sandbox`   | 沙箱镜像和资源上限，见「沙箱」                                                                                   |
| `limits`    | 单次回答的输出上限、一轮最多调用多少次模型（默认 32）、上游多久没有输出就中止（默认 10 分钟）                    |
| `memory`    | 自动记忆蒸馏的模型和调度。不写时关闭自动蒸馏，保留手动记忆和本地历史检索                                         |
| `title`     | 自动会话标题用的模型。不写时只用首条提问的第一行；写了就在首轮结束后生成一次，失败或超时保留临时标题             |

聊天用户不在 YAML 里，在 `/admin` 的「安全」页添加。旧配置里还留着 `auth` 一节时，后端启动报错并指名这一节。

几点约定：

- **密钥三选一**：`apiKey` 把密钥直接写在配置里，`apiKeyFile` 读文件，`apiKeyEnv` 读环境变量。只能写一个，写了不止一个时后端拒绝启动。用 `apiKey` 时密钥就在配置文件里，注意保管这个文件。`server/config.local.yaml` 已经在 git 的忽略列表里。
- **供应商名和模型名**。前端按名字识别模型，所以供应商名在全部供应商里唯一，同一个供应商里的模型名也要唯一；重名时后端报错退出。
- **`compat`**。经网关或局域网代理接入的模型，pi-ai 可能猜不准它的兼容性，表现为关不掉思考，或者请求里多出网关不认的字段。供应商和单个模型都可以写一段 `compat`，原样交给 pi-ai 纠正。

## 管理后台（`/admin`）

管理后台有自己的口令，和聊天登录分开。用 `ADMIN_PASSWORD` 或 `ADMIN_PASSWORD_FILE` 设置；Docker 模板从 `.env` 把 `ADMIN_PASSWORD` 传进去。两个都没设时，第一次访问会让你设置至少 6 个字符的口令，scrypt 哈希存进 `<dataDir>/admin.json`（权限 0600）。后台用 `chatbot_admin` 这个 Cookie，作用域是 `/admin`；聊天登录进不了后台，后台登录也调不了聊天接口。

后台能做的事：

- **供应商和模型**。从预设开始（DeepSeek 的 Anthropic 或 OpenAI 兼容接口、Anthropic、OpenAI、Google Gemini、OpenRouter、自定义），从 pi-ai 内置目录添加模型，从上游的 `/models` 发现模型，还能对单个模型发一个小请求测试连接。
- **聊天用户**。在「安全」页添加用户，填名称和口令；登录时填的口令决定是谁。列表里显示每个用户的 id。改口令或删除用户会让这个用户已登录的设备失效，删除还会删掉这个用户的全部数据。没有用户时前台不需要登录。
- **联网**。配置搜索和读网页的后端及密钥。
- **自动标题和记忆**。从已配置的模型里各选一个，并调整记忆的调度。
- **上限和沙箱**。设置输出、步数和空闲上限，设置沙箱镜像与资源上限，并在概览页拉取镜像。

保存时先校验整份配置，再把 YAML 写盘（权限 0600），然后在运行中换掉配置。新请求立即使用新配置；正在生成的回答用开始时的配置跑完。沙箱设置只对之后新建的容器生效，已有的容器保持创建时的限制，直到被删掉重建。整个过程不用重启。

密钥在后台只以掩码出现：长的 inline 密钥只露头尾各 4 个字符，短的整体显示圆点；`apiKeyFile`、`apiKeyEnv` 只显示文件名或变量名，不显示值。保存无关改动时，这两种写法会原样保留。

## 部署

长期运行最省事的是快速开始里的 Docker Compose。[`deploy/docker-compose.yml`](deploy/docker-compose.yml) 用发布的应用镜像，除非手动停止否则自动重启，映射 `PORT`（默认 8790），并挂载数据目录和宿主机的 Docker 套接字。

- `HOST_DATA_DIR` 要写宿主机的绝对路径。沙箱工作区的 bind mount 以它为源，容器里的 `/data` 不能代替。默认是执行 Compose 时的 `$PWD/data`。
- `PUID` 和 `PGID`（默认 1000）拥有数据目录，并在沙箱里执行命令。入口脚本只改数据目录这一层的所有者，然后加上 Docker 套接字所属的组再降权。
- 想自己构建应用镜像，取消 Compose 文件里 `build: ..` 的注释。CI 发布 `linux/amd64` 和 `linux/arm64` 两个平台的镜像到 `ghcr.io/greenteodoro839/chatbot`。

应用本身不放进 Docker 时，交给 systemd。仓库里有现成的单元文件 [`deploy/chatbot.service`](deploy/chatbot.service)，按注释改用户、目录和 `node` 的路径，注释里也写了怎么用 `EnvironmentFile` 传启动变量。然后：

```sh
sudo cp deploy/chatbot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now chatbot
journalctl -u chatbot -f
```

运行前确认三件事：`pnpm install` 和 `pnpm build` 已经做过，沙箱镜像已经拉取，`dataDir` 对运行服务的用户可写。部署在服务器上时，建议把 `dataDir` 指到仓库以外的目录（例如 `/var/lib/chatbot`），更新代码时不会和数据混在一起。沙箱仍然需要访问 Docker。

### 反向代理和 HTTPS

登录状态通过 Cookie 传递，对外使用时放在 HTTPS 后面。用 Caddy 时，[`deploy/Caddyfile.example`](deploy/Caddyfile.example) 改一下域名就能用：

```caddyfile
chat.example.com {
    encode zstd gzip
    request_body {
        max_size 64MB
    }
    reverse_proxy 127.0.0.1:8790 {
        flush_interval -1
    }
}
```

Caddy 自己申请和续签证书，默认带上 `Host` 和 `X-Forwarded-Proto`，`flush_interval -1` 关掉缓冲，回答才能流式转发。

用 nginx 时：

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
- 有了 `X-Forwarded-Proto: https`，聊天和后台的登录 Cookie 都会带上 `Secure`。
- 聊天和后台的登录限速都按连接的来源地址计数（10 分钟内最多失败 10 次）。放在反向代理后面时，所有登录都来自代理的地址，这个计数是全站共用的。

## 沙箱

模型第一次需要运行代码时，后端为当前对话启动一个容器。容器里是 Python 3.13（numpy、pandas、matplotlib、openpyxl、pypdf、python-docx、python-pptx、pillow 等）、Node 22 和常用的命令行工具（curl、git、jq、poppler、ImageMagick 等），带中文字体。上传的附件在 `uploads/` 里只读，模型按提示把产出放进 `output/`；这一轮里新写入或改动的文件都会列在回答下面，可以下载。闲置 30 分钟后容器停掉但不删除，下次用时再启动，里面 `pip install` 装的东西还在。

Dockerfile 在 [`sandbox/`](sandbox/Dockerfile)。每次推送到 `main` 并且 CI 的检查通过后，CI 从它构建沙箱镜像，也从根目录的 `Dockerfile` 构建应用镜像，一起发布到 ghcr（`linux/amd64` 和 `linux/arm64`）；推 `v*` git 标签时也发布。仓库里不放预先构建好的镜像。

Docker 应用镜像把 `CHATBOT_SANDBOX_IMAGE` 设为 `ghcr.io/greenteodoro839/chatbot-sandbox:latest`，`/admin` 的概览页能直接拉取。从源码运行时仍然默认用 `chatbot-sandbox:local`，用 `pnpm sandbox:pull` 或 `pnpm sandbox:build`。

```sh
pnpm sandbox:pull      # 从 ghcr 拉取 :latest，打上源码安装使用的名字 chatbot-sandbox:local
pnpm sandbox:build     # 自己构建，适合改了 Dockerfile 或 tools.py 的时候
```

- **镜像名和版本**。源码安装默认用 `chatbot-sandbox:local`，要用别的名字或固定的版本时在配置或 `/admin` 的 `sandbox.image` 里写，例如 `ghcr.io/greenteodoro839/chatbot-sandbox:sha-1a2b3c4`。镜像的标签：`latest` 跟着 `main`，每个发布过的提交有 `sha-<七位哈希>`，推 `v*` git 标签时再加一个同名的。更新代码之后记得重新拉取。
- **换镜像站**。自己构建时可以用构建参数 `BASE_IMAGE`、`NODE_IMAGE` 和 `PIP_INDEX_URL`：

  ```sh
  docker build -t chatbot-sandbox:local \
    --build-arg BASE_IMAGE=<python:3.13-slim 的镜像> \
    --build-arg NODE_IMAGE=<node:22-slim 的镜像> \
    --build-arg PIP_INDEX_URL=<pip 源> sandbox
  ```

- **资源上限**。默认不限内存和 CPU，进程数上限 1024。要收紧时在配置里写 `sandbox.memoryMb`、`sandbox.cpus` 和 `sandbox.pidsLimit`。
- **改镜像**。`sandbox/tools.py` 是后端读写工作区用的工具，它的子命令和退出码是后端和镜像之间的约定，改它要连后端一起改。其余的包和工具随便加，加完 `pnpm sandbox:build`。
- **已有容器不会自动更新**。容器只在不存在时才创建，换了镜像或者改了资源上限，已有的容器还是创建时的样子，直到它的对话被删除。要马上生效，就删掉对应的容器（名字是 `chatbot-sb-<用户 id>-<会话 id>`，没有登录用户时是 `chatbot-sb-default-<会话 id>`），下次用到时后端按新的镜像重建，工作区里的文件不受影响。

## 数据与备份

```
<数据目录>/
  config.yaml            启动文件是它时，/admin 保存的配置
  admin.json             管理员口令的 scrypt 哈希，权限 0600
  users.json             登录用户：名称和 scrypt 口令哈希，权限 0600
  users/<用户 id>/
    chat.db                会话（SQLite）
    files/<文件 id>/       附件原件
    workspaces/<会话 id>/  沙箱工作区：files/ 沙箱可写，uploads/ 是上传的文件，只读
    memory/memory.json     记忆
```

登录用户在 `/admin` 的「安全」页添加，登录时填的口令决定用哪个 `users/<用户 id>/`。一个用户都没有时不需要登录，数据都放在 `users/default/`。后端读的是 `server/config.local.yaml` 或用 `--config` / `CHATBOT_CONFIG` 指定的文件时，`/admin` 会写回那份文件；`admin.json` 和 `users.json` 始终在数据目录里。

会话库用的是 SQLite 的 WAL 模式，刚写入的数据可能还在旁边的 `-wal` 文件里，所以运行中直接拷 `chat.db` 拿到的可能是不完整的副本。备份有两种做法：

- **停服务**，拷走整个数据目录。这是完整的备份。配置文件在数据目录以外时，也把它一起拷走。
- **不停服务**，用 `VACUUM INTO` 导出一份一致的 `chat.db`，再把 `files/`、`memory/` 和 `workspaces/` 直接拷走。它们是普通文件，拷贝期间有人上传或删除附件的话，副本可能对不上。每个用户各导一份：

  ```sh
  sqlite3 <数据目录>/users/<用户 id>/chat.db "VACUUM INTO '/备份路径/chat.db'"
  ```

## 安全须知

- **只给信任的人用。** 登录用户靠口令区分，每个用户的对话、附件、记忆和沙箱互相分开；知道某个用户口令的人就是这个用户。管理后台另有独立口令。
- **看住 `/admin`。** 后台能改供应商、密钥、聊天用户和沙箱。对外之前先设好管理员口令（`ADMIN_PASSWORD` 或 `ADMIN_PASSWORD_FILE`），否则第一个访问的人会设定它。
- **沙箱默认联网**，`pip install`、`curl` 开箱能用，也能访问你所在的局域网。没有联网开关；需要隔离时自己加一条 Docker 网络规则。
- **不防提示词注入。** 网页内容可能诱导模型跑出不该跑的命令，这是已知并接受的风险，隔离只靠容器。
- **用普通用户运行后端。** 沙箱里的命令以后端进程的 uid 执行，用 root 运行就失去了这一层。
- **密钥不会完整离开后端。** 管理后台只收到掩码；完整密钥不下发到浏览器，不写日志，不进沙箱和它的环境变量。

## 开发

| 命令                 | 用途                                                       |
| -------------------- | ---------------------------------------------------------- |
| `pnpm dev`           | 聊天前端（8090）、管理后台（8091）和后端（8790），带热重载 |
| `pnpm build`         | 构建两个前端到 `dist/`                                     |
| `pnpm build:chat`    | 只构建聊天前端                                             |
| `pnpm build:admin`   | 构建管理后台到 `dist/admin/`                               |
| `pnpm start`         | 启动后端，同时提供构建好的前端和接口                       |
| `pnpm config:check`  | 校验启动配置并打印摘要                                     |
| `pnpm type`          | TypeScript 类型检查                                        |
| `pnpm lint`          | oxlint                                                     |
| `pnpm format`        | oxfmt 格式化                                               |
| `pnpm test`          | 后端的单元测试和集成测试（`node --test`）                  |
| `pnpm docker:build`  | 构建应用镜像 `chatbot:local`                               |
| `pnpm sandbox:pull`  | 拉取 CI 发布的沙箱镜像                                     |
| `pnpm sandbox:build` | 本地构建沙箱镜像                                           |

`pnpm test` 里，`tools.py` 的单元测试需要 `PATH` 里有 `python3`；沙箱的集成测试用真实的 Docker，需要本机能执行 `docker`，并且有 `chatbot-sandbox:local` 这个镜像。缺了对应的条件，这些测试会跳过。CI 在推送到 `main`、推 `v*` 标签和提 PR 时跑类型检查、lint、协议一致性检查、构建和全部测试（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）。

```text
src/        聊天前端（React 18、zustand、rspack），在 chat-demo 基础上改造
admin/      管理后台前端（React 18、rspack），构建到 dist/admin
shared/     前后端共用的协议类型和纯函数
server/     后端，管理接口在 server/src/admin/
sandbox/    沙箱镜像的 Dockerfile 和 tools.py
deploy/     Docker Compose、Caddy 和 systemd 模板
doc/        设计文档（中文），从 doc/README.md 读起
```

## 许可证

[MIT](LICENSE)。本项目基于 [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)（MIT）改造，保留了它的界面和大部分前端代码；联网搜索、读网页和沙箱工具的一部分做法取自 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）。
