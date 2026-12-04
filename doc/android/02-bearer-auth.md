# 后端 Bearer 鉴权扩展

现有后端使用无状态签名 Cookie（`chatbot_session`，30 天有效，见 `server/src/auth.ts`）。为方便 Android 原生客户端统一管理登录态、SSE 长连接、Coil 图片加载和离线/多站切换，在**完全保持 Web Cookie 行为不变**的前提下，为后端补齐 `Authorization: Bearer <token>` 支持。

2026-12-04 多用户合并后：令牌是四段 `用户id.过期时间.随机串.签名`，第一段的用户 id 决定用哪个用户的密钥（由口令哈希派生），App 仍然把它当成不透明字符串；`<dataDir>/users.json` 取代了 `config.auth`，改口令或删除用户只让这个用户的令牌失效，见 [../plan/29-multi-user.md](../plan/29-multi-user.md)。`AppCoordinator` 在 401、冷启动或重新探测时发现令牌已失效、登录成功这三种情况下清掉 Room 会话缓存。

## 设计原则

- **复用同一套令牌算法**：继续用 `createSessionToken` / `verifySessionToken`，无状态，后端重启后手机端仍保持登录，不新增数据库表或配置项。2026-12-04 起令牌是四段，带用户 id，见上面的说明。
- **零破坏 Web 兼容**：浏览器侧不改一行代码；现有 `POST /api/auth/login`、`GET /api/status` 和全部测试行为逐字节保持一致。
- **校验优先级清晰**：请求同时携带两种凭据时优先读 `Authorization: Bearer`，没有再回退读 Cookie。

## 接口变更

### 1. 鉴权解析（`/api/*` 中间件与 `GET /api/status`）

新增辅助函数 `readBearerToken(header: string | undefined): string | undefined`：

- 解析 `Authorization` 请求头，匹配大小写不敏感的 `Bearer <token>`（允许前后空白），提取 `<token>`；格式不符返回 `undefined`。
- 中间件与 `GET /api/status` 中按以下顺序取令牌：
  ```ts
  const token =
    readBearerToken(c.req.header('authorization')) ??
    readCookie(c.req.header('cookie'), SESSION_COOKIE)
  ```
- 校验逻辑沿用 `verifySessionToken`；2026-12-04 起密钥按令牌第一段的用户 id 从 `users.json` 派生，见上面的说明。
- 没有登录用户时（`users.json` 为空或不存在），所有接口照旧放行，`GET /api/status` 返回 `{ authRequired: false, loggedIn: true }`。

### 2. 登录接口（`POST /api/auth/login`）

在现有请求体 `{ password: string }` 基础上，支持可选的请求头 `X-Auth-Mode: bearer`（或请求体可选字段 `mode?: 'cookie' | 'bearer'`，二者取请求头优先，默认 `'cookie'`）：

- **`cookie` 模式（默认，Web 现有行为）**：
  - 口令校验通过后设 `Set-Cookie: chatbot_session=...`，返回 `204 No Content`。
  - 未配置口令时直接返回 `204 No Content`。
- **`bearer` 模式（Android 客户端使用）**：
  - 口令校验通过后**不设 Cookie**，返回 `200 OK` 与 JSON：
    ```json
    {
      "token": "<createSessionToken(...)>",
      "expiresAt": 1798531200000
    }
    ```
  - 未配置口令时返回 `200 OK`：`{ "token": null, "expiresAt": null }`。
  - 口令错误仍返回 `401`，并共用现有的 `LoginLimiter` 失败限速。

`shared/protocol.ts` 同步补充类型：

```ts
export type LoginRequest = {
  password: string
  mode?: 'cookie' | 'bearer'
}

export type LoginTokenResponse = {
  token: string | null
  expiresAt: number | null
}
```

### 3. 登出接口（`POST /api/auth/logout`）

沿用无状态设计，后端仍返回 `204` 并清 Cookie；Android 客户端直接清空本地保存的 Token 即可。若需要强制吊销全部设备登录态，在服务器配置里修改口令并重启，所有旧 Cookie 和 Bearer Token 立即失效。

### 4. Origin 检查与反向代理

- `server/src/http/origin.ts` 的 `isSameOrigin` 已对不带 `Origin` 头的请求直接放行，OkHttp 发起的 `POST / PUT / PATCH / DELETE` 天然通过，不需要额外放宽 CORS。
- 反向代理（nginx / Caddy）需要确保不剥离 `Authorization` 头（标准配置默认透传）。

## Android 端令牌处理

- 令牌存入由 Android Keystore 保护的本地加密存储，**绝不写入日志、崩溃栈或导出的文本**。
- `OkHttpClient` 挂载 `AuthInterceptor`：当 `token != null` 时，只给发往所配置服务器（协议、主机、端口一致）的请求写入 `Authorization: Bearer <token>`，`/api/auth/login` 除外。站点图标、正文外链图片这类第三方地址走同一个客户端，但不带令牌。
- 图片加载（Coil 加载 `/api/files/:id` 和 `/api/workspaces/:sessionId/file`）与 SSE 客户端（`POST /api/chat`、`GET /api/sessions/:id/stream`）复用同一个带拦截器的 `OkHttpClient`。
- 本服务器的接口（`/api/status`、`/api/auth/login` 除外）返回 HTTP 401 时，清除本地令牌并引导用户重新输入口令（不清除已配置好的服务器地址）；第三方地址的 401 不算。
- 临近过期（例如剩余不足 7 天且应用在前台）或返回 401 时提示重新登录；若后端未设口令（`authRequired: false`），跳过登录页直接进入会话。

## 验证项

在 `server/test/auth.test.ts` 与 `server/test/http.test.ts` 补充单元测试：

1. `readBearerToken` 解析标准头、小写 `bearer`、多余空格、非法格式与空值。
2. `POST /api/auth/login` 带 `mode: 'bearer'`（或 `X-Auth-Mode: bearer`）返回 `200` 及 `{ token, expiresAt }`，且不发 `Set-Cookie`；不带时保持返回 `204` + `Set-Cookie`。
3. 携带有效 Bearer Token 可正常访问 `GET /api/status`（`loggedIn: true`）、`GET /api/models`、`GET /api/sessions`、`POST /api/chat`（SSE）、`GET /api/files/:id`、`GET /api/workspaces/:sessionId/file`。
4. 伪造、篡改或过期的 Bearer Token 返回 `401`；口令错误照常触发限速返回 `429`。
5. 未配口令时 `mode: 'bearer'` 返回 `{ token: null, expiresAt: null }`，不带头也能正常调用全部接口。

Android 端在 `android/app/src/test/java/com/chatbot/android/data/AuthInterceptorTest.kt` 里证明：第三方地址（如 `https://www.google.com/s2/favicons`）永远收不到 Bearer 头，被重定向到别的源时不转发，它们的 401 也不会触发登出。
