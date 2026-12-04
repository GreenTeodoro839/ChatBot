# 管理后台

2026-12-04 完成。目标：不编辑 YAML 也能把站配起来。管理后台和聊天前端、聊天接口彼此隔离，配置保存后热更新，不打断正在生成的回答。

2026-12-04 多用户合并后，聊天登录口令从配置里移走了：登录用户在「安全」页的 `UsersCard` 里管理，接口是 `/admin/api/users*`，规则见 [29-multi-user.md](29-multi-user.md)；`PUT /admin/api/config` 收到 `auth` 返回 400，「功能」页里的登录口令卡片也去掉了。

## 隔离边界

- 前端在 `admin/`，React + rspack，自己的入口 `admin/main.tsx`、样式、i18n 和构建配置 `admin/rspack.config.ts`。产物在 `dist/admin/`，`publicPath` 为 `/admin/`；开发服务器 8091，把 `/admin/api` 代理到后端 8790。`pnpm build` 同时构建聊天前端和后台，`pnpm build:admin` 只构建后台。
- 后端在 `server/src/admin/`：`auth.ts` 鉴权，`secrets.ts` 密钥掩码与保留，`config-dto.ts` 读写配置，`presets.ts` 预设/发现/测试，`routes.ts` HTTP 路由，`index.ts` 导出。
- `main.ts` 用 `createAdminApp` 建子应用，`server/src/http/app.ts` 只在 `/admin` 挂载它，后台静态文件从 `dist/admin` 取。管理接口是 `/admin/api/*`，和聊天的 `/api/*` 完全分开。
- 后台路由不放在 `server/src/http/`，所以 `conformance/protocol-manifest.json` 的 sources 仍然只有聊天侧的文件，`pnpm conformance:check` 不受后台影响。后台写接口自己校验 `Origin`，登录失败单独限速（10 分钟 10 次）。

## 独立的登录

- Cookie 是 `chatbot_admin`，`Path=/admin`，`HttpOnly`，`SameSite=Strict`，30 天，HTTPS 下带 `Secure`。聊天的 Cookie 是 `chatbot_session`，两者签名密钥不同；测试验证了聊天 Cookie 进不了后台，后台 Cookie 也进不了聊天接口。
- 口令来源按优先级：
  1. 环境变量 `ADMIN_PASSWORD`（非空）；
  2. `ADMIN_PASSWORD_FILE` 指向的文件（读不到或为空时启动报错）；
  3. `<dataDir>/admin.json`；
  4. 都没有时进入首次设置。
- 首次设置要求至少 6 个字符，用 scrypt（N=16384，r=8，p=1，16 字节盐、32 字节哈希）存进 `admin.json`，原子写入、权限 0600。设置成功后直接登录。
- 环境变量提供的口令不能在后台修改（接口返回 400）；文件来源可以改，改完旧 Cookie 立即失效并换发新 Cookie。
- 后台登录失败限速与聊天登录相同：按来源地址 10 分钟内最多 10 次，内存计数。

## 配置的读和写

- `GET /admin/api/config` 返回带掩码的视图：供应商、搜索、读网页、沙箱、自动记忆、自动标题、上限，以及 `infra`（配置文件、数据目录、宿主机数据目录、静态目录、监听、Node 版本、环境变量覆盖）和 `resolvedModels`。登录用户不在配置里，见文首的说明。
- 密钥永不回显：inline 且长度 ≥10 时只露头尾各 4 个字符，短密钥显示 `••••`；`apiKeyFile` / `apiKeyEnv` 只给来源和文件名或变量名。
- `PUT /admin/api/config` 接受 `keep`、`clear`、`inline`、`file`、`env` 五种输入。`keep` 从上一份原始 YAML 里原样搬回，所以保存无关改动不会把 `apiKeyFile` / `apiKeyEnv` 变成解析后的 inline 值；供应商改名用 `previousId` 找到旧密钥。报错信息会抹掉本次提交的 inline 密钥。
- 保存时先用 `parseConfigObject` 校验整份配置，再用 `buildRuntimeSnapshot` 建 registry、搜索、记忆和标题运行时；任何一步失败都不写盘、不切换。成功后 YAML 原子写到启动时的配置文件（`<dataDir>/config.yaml`、`server/config.local.yaml` 或显式 `--config` 的那份），权限 0600。

## 热更新

- `RuntimeHolder.reload` 串行执行：建新快照 → 原子写 YAML → 换 `current` → 通知订阅者。两次保存同时到达也按顺序处理，失败不会卡住后面的重载。
- 聊天侧的 `POST /api/chat` 在开始时抓一次快照，整轮都用它；配置在生成中途变化，不影响这一轮。下一轮从 holder 取新快照。`/api/models` 等也立即按新配置生效（`server/test/runtime.test.ts` 有进行中一轮的测试）。
- `main.ts` 订阅重载，把沙箱参数推给 `SandboxManager.configure`。沙箱的资源限制只对之后新建的容器生效；已有容器（包括停掉后再启动的）保持创建时的限制，直到被删掉重建。
- 沙箱镜像拉取成功后清掉聊天侧的可用性缓存，不用重启。

## 供应商向导

- **预设**：DeepSeek（Anthropic 接口）、DeepSeek（OpenAI 接口）、Anthropic、OpenAI、Google Gemini、OpenRouter、自定义。每个预设带 id、协议、地址和建议模型。
- **内置目录**：从 pi-ai 的 `getBuiltinProviders` / `getBuiltinModels` 取，过滤到 `SUPPORTED_APIS`，可以按 provider 匹配或搜索后添加。
- **上游发现**：OpenAI 兼容走 `<base>/models` + `Authorization: Bearer`；Anthropic 走 `<base>/v1/models`（base 已以 `/v1` 结尾时不重复）+ `x-api-key` 和 `anthropic-version`；Gemini 走 `<base>/models` + `x-goog-api-key`，密钥不放查询串。10 秒超时，结果去重排序，错误里的密钥抹掉。
- **连接测试**：用该模型发一句 `Reply with OK.`，`maxTokens: 16`，15 秒超时，返回延迟和最多 200 字的回复预览；缺密钥、上游报错或超时都返回 `ok:false`。
- **拉取镜像**：概览页的按钮调用 `POST /admin/api/sandbox/pull`，可带镜像名；同时只允许一个拉取（第二个 409），失败返回 `ok:false` 和抹掉密钥的错误。

## 验证

`server/test/admin.test.ts` 覆盖：首次设置的长度、权限和 Cookie，登录失败限速，改口令，环境变量优先且不可改，Cookie 隔离，Origin 校验，密钥掩码（含短密钥），保存后立即生效，保留 file/env 写法，改名保留密钥，无效配置不落盘且不回显，catalog，三种上游发现，连接测试，镜像拉取，静态文件，密钥工具。

`pnpm conformance:check` 确认 `conformance/protocol-manifest.json` 没有因为后台改动而变化；`pnpm type`、`pnpm lint`、`pnpm test` 全过。浏览器里的检查项：按 README 的「管理后台」走一遍，首次设置、加供应商、发现或测试模型、在「安全」页加登录用户、开关搜索和记忆、改沙箱并拉镜像，保存后聊天侧立即生效。
