# 架构、布局和硬性约束

## 整体结构

在现有 clone 上开发，分支 `main`（最初叫 `chatbot`，2026-11-28 改名）。仓库根目录就是项目目录。前端留在仓库根目录，新增 `server/`（后端）、`sandbox/`（沙箱镜像）和 `shared/`（前后端共用的协议类型）。

2026-11-30 起开源，公开仓库、CI 和沙箱镜像的发布见 [24-open-source.md](24-open-source.md)。

2026-12-04 起支持多用户：登录时填的口令决定是谁，每个用户的数据在 `data/users/<用户id>/`，规则见 [29-multi-user.md](29-multi-user.md)。

```
浏览器（chat-demo 前端，改造）
  │ 同源 /api/*：登录、读会话、用户操作、附件、SSE 聊天流、文件下载
  ▼
后端 server/（Node 26 原生运行 TypeScript，HTTP 框架用 Hono，不打包）
  ├ 模型层   @earendil-works/pi-ai
  ├ 循环     流式调模型 → 执行工具 → 回传结果 → 直到给出回答；一轮在后端跑完，回复写进会话
  ├ 工具     web_search / web_fetch（后端可选，见 15-web-backends.md）
  │          bash / list_dir / read_file / write_file（沙箱）
  ├ 沙箱     每个对话一个容器，工作区在 data/users/<用户id>/workspaces/<会话id>/
  ├ 记忆     data/users/<用户id>/memory/memory.json，用户在设置里手动维护，每轮请求时注入系统提示词
  └ 存储     data/users/<用户id>/chat.db 存会话，files/ 存附件，workspaces/ 是沙箱工作区
```

## 目录布局

| 路径                    | 内容                                                         |
| ----------------------- | ------------------------------------------------------------ |
| `src/`                  | 前端（React 18.3、zustand、rspack），在 chat-demo 基础上改造 |
| `admin/`                | 管理后台前端（React 18、rspack），构建到 `dist/admin/`       |
| `shared/protocol.ts`    | 前后端共用的协议类型，只有类型                               |
| `shared/session.ts`     | 会话、消息的类型和消息树的操作，前后端共用的纯函数           |
| `shared/reply.ts`       | 把流式事件合并进回复、拼历史的纯函数，前后端共用             |
| `shared/users.ts`       | 管理后台登录用户接口的类型                                   |
| `server/`               | 后端                                                         |
| `server/src/http/`      | Hono 应用、请求体、静态文件、SSE                             |
| `server/src/auth.ts`    | 会话令牌、Cookie、登录限速                                   |
| `server/src/users/`     | 登录用户（`users.json`）、每个用户的存储和沙箱               |
| `server/src/admin/`     | 管理后台的鉴权、配置读写和 HTTP 接口                         |
| `server/src/providers/` | 把配置里的供应商注册进 pi-ai                                 |
| `server/src/chat/`      | 系统提示词、上下文构造、流式循环                             |
| `server/src/tools/`     | 七个工具                                                     |
| `server/src/search/`    | 搜索和读网页的适配器                                         |
| `server/src/sandbox/`   | Docker 容器管理                                              |
| `server/src/storage/`   | 会话、附件、导入、工作区                                     |
| `server/src/memory/`    | 用户记忆的存储和注入                                         |
| `sandbox/`              | 沙箱镜像的 Dockerfile、入口脚本和 `tools.py`                 |
| `data/`                 | 运行数据，不进 git                                           |
| `deploy/`               | systemd 单元示例                                             |
| `.github/workflows/`    | CI：类型检查、lint、构建、测试，发布沙箱镜像                 |
| `doc/`                  | 本文档                                                       |

后端的依赖：`@earendil-works/pi-ai`（版本钉死在 1.7.0）、`yaml`、`hono`、`@hono/node-server`，本地抓取网页另加 `turndown` 和 `@joplin/turndown-plugin-gfm`。会话存储用的 `node:sqlite` 是 Node 内置的，不算依赖。

## 配置

`server/config.example.yaml` 是模板。`server/config.local.yaml` 放本机的配置（密钥等），不进 git。配置只有一个文件，默认读它，可以用 `--config <路径>` 或环境变量 `CHATBOT_CONFIG` 指定别的文件；配置里的相对路径按配置文件所在的目录解析。内容包括：监听地址和端口、数据目录、模型供应商列表、搜索和读网页的后端及密钥、沙箱参数、各类上限。登录用户不在配置文件里，在管理后台的「安全」页添加；旧配置里的 `auth` 一节会让后端启动失败，见 [29-multi-user.md](29-multi-user.md)。

每个供应商写明协议（pi-ai 的协议 id，例如 `anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`）、地址、密钥和模型列表。密钥有三种给法，只能写一种：直接写在配置里（`apiKey`）、读文件（`apiKeyFile`）、读环境变量（`apiKeyEnv`），写了不止一种就报错。搜索和读网页的密钥写法相同。2026-11-30 之前只认后两种，直接写会报错。

供应商和单个模型都可以写一段 `compat`，原样透传给 pi-ai，用来纠正它对兼容性参数的猜测。这一点对局域网里的网关很重要。pi-ai 按 `provider` 和 `baseUrl` 猜，猜不到的网关会被它按 OpenAI 的新接口对待，发 `max_completion_tokens`、`store: false` 这些字段，思考也关不掉。常见的写法是 `supportsStore: false`、`maxTokensField: max_tokens`，再加一个能关掉思考的 `thinkingFormat`。

模型列表可以写死，也可以省略后向供应商的 `/models` 接口自动发现。自动发现是可选项，M1 先不做。

供应商名要唯一，模型名在同一个供应商里要唯一：前端只认名字，见 [23-model-names.md](23-model-names.md)。供应商不写 `name` 时用 `id`，模型不写 `name` 时用 pi-ai 内置目录里的名字。配出重名的供应商，或者同一个供应商里重名的模型，后端报错退出，不启动。

验证时用的 DeepSeek 供应商大致如下，字段以 M1 的实现为准：

```yaml
providers:
  - id: deepseek
    name: DeepSeek
    api: anthropic-messages
    baseUrl: https://api.deepseek.com/anthropic
    # 密钥直接写在配置里；也可以换成 apiKeyFile 或 apiKeyEnv
    apiKey: sk-...
    models:
      - id: deepseek-flash
      - id: deepseek-v4-pro
```

## 前端硬性约束

前端整体必须保持 chat-demo 现在的样子，不重新设计。

- 不改布局、配色、字体、间距、圆角和动效。颜色和尺寸一律用 `src/app/theme.css` 里现有的 `--dsw-*`、`--ds-*` 变量。
- 新增的控件（登录页、模型选择、命令行、文件行、产出文件）照现有同类控件的做法写：用 `src/components/base/` 里的基础组件（`Button`、`IconButton`、`Menu`、`Modal`、`Select`、`Tooltip`），用现有的 CSS Module 类，图标沿用 `icons.tsx` 的风格。
- 不引入 UI 组件库、Tailwind、图标库或路由。
- 新文案同时加到 `src/i18n/zh.ts` 和 `en.ts`。`zh.ts` 是 key 的来源，`en.ts` 的类型会强制两边一致。

## 隔离做到哪一步

这个站只给信任的人用，限制从简，只保留不花代价、也不影响使用的部分。

- 隔离靠 Docker 容器本身。沙箱里的命令只看得到自己的工作区，碰不到宿主机的文件。
- 沙箱默认联网，`pip install`、`curl` 开箱能用。没有联网开关。
- 沙箱的内存和 CPU 默认不设上限，进程数上限是 1024。需要收紧时在配置里改。
- 提示词从简。系统提示词和工具结果里不写防御提示词注入的内容，不为这个多花 token。
- 宿主机读工作区里的文件时通过容器执行，不在自己的文件系统上解析沙箱里的路径，上传目录以只读方式挂进容器。这只是实现方式，不影响使用。原因是沙箱里可以造出指向宿主机的符号链接。
- 密钥只在后端进程里使用，不进浏览器、不进日志、不进沙箱。
