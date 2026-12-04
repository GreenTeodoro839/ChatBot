# 前后端协议

前端一律请求同源 `/api/*`，带登录 Cookie。聊天是 `POST /api/chat`，用 SSE 流式返回。前端现有的 SSE 解析器 `src/services/api/sse.ts` 不用改。

2026-12-04 多用户合并后，`/api/status` 和登录都按 `<dataDir>/users.json` 判断，不再是 YAML 里的口令；登录时填的口令决定是哪个用户，见 [29-multi-user.md](29-multi-user.md)。

协议类型写在 `shared/protocol.ts`，前后端共用。这个文件只有类型，没有运行时代码。前端导入时写 `.js` 后缀（rspack 会解析到 `.ts`），后端写 `.ts` 后缀。

## 聊天请求

`POST /api/chat` 的请求体是用户的一次操作。前端不传历史：会话存在后端，历史由后端从存着的会话里取。有哪几种操作、后端各自做什么，见 [19-backend-sessions.md](19-backend-sessions.md)。类型是 `shared/protocol.ts` 里的 `ChatCommand` 和 `TurnSettings`。

```ts
type ChatCommand = TurnSettings &
  (
    | { op: 'send'; sessionId: string; question: UserMessage; replyId: string }
    | { op: 'regenerate'; sessionId: string; messageId?: string; replyId: string }
    | {
        op: 'edit'
        sessionId: string
        /** 被编辑的提问 */
        messageId: string
        /** 编辑后的新提问，沿用原来的附件 */
        question: UserMessage
        replyId: string
      }
  )
```

- 提问的消息 id 和占位回复的 id 由前端生成并带上，本地的乐观更新和后端存下的一致。占位回复的形状两边也一样：`{ id, role: 'assistant', createdAt, model, thinking, search, replay: null, status: 'pending', blocks: [] }`，其中 `thinking` 是 `reasoning` 不是 `'off'`，`search` 取自 `tools.web`。
- 历史是当前分支上、本次提问之前的所有轮次，只带正文和 `replay`，不带界面上用的块。重新生成和编辑提问时取截断后的路径，和原来前端的做法一致。
- 没有走完的轮次（出错、中途停止）`replay` 为 `null`，后端只用 `text` 重建上下文。
- `client.reminder` 是前端用 `createLatestReminder()` 算出来的一行字：日期、星期、位置、平台、语言。后端原样放进系统提示词，这样地区数据不用搬到后端。
- `model` 是 `{ provider, name }`，供应商名和模型名，来自 `GET /api/models`。前端不接触供应商 id 和模型 id，见 [23-model-names.md](23-model-names.md)。
- `reasoning` 是 `'off'` 时，后端不传推理档位。开关打开时带用户选的档位。没选过时是 `GET /api/models` 里这个模型的 `levels[0]`，后端按 high、medium、low 的优先顺序排。
- 请求不合法返回 400。这个会话已有一轮在生成返回 409。`regenerate` 和 `edit` 的会话不存在返回 404，消息不在当前路径上返回 400。这些都是普通的 HTTP 状态码，在开流之前给出。

## 流式事件

每条 SSE 的 `data` 是一个带 `type` 字段的 JSON。`index` 是这一块在整个回答里的序号，前端据此把增量归并到对应的块。

| 事件                                               | 其余字段                                                                  | 说明                                                                                                                                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `start`                                            | `turnId`、`model`                                                         | 请求已受理。`turnId` 给停止接口用                                                                                                                                                                                                                |
| `thinking_start`、`thinking_delta`、`thinking_end` | `index`、`delta`                                                          | 思考内容                                                                                                                                                                                                                                         |
| `text_start`、`text_delta`、`text_end`             | `index`、`delta`                                                          | 正文                                                                                                                                                                                                                                             |
| `tool_start`                                       | `index`、`toolCallId`、`tool`、`input`                                    | 参数校验通过，开始执行工具                                                                                                                                                                                                                       |
| `tool_update`                                      | `index`、`output`                                                         | 输出的增量，只追加。约 100 毫秒或每 4 KB 转发一次                                                                                                                                                                                                |
| `tool_end`                                         | `index`、`status`、`exitCode`、`durationMs`、`output`、`sources`、`pages` | `status` 是 `done`、`error` 或 `timeout`；`output` 已截断                                                                                                                                                                                        |
| `usage`                                            | `input`、`output`、`cacheRead`、`cacheWrite`、`cost`                      | 本轮累计用量                                                                                                                                                                                                                                     |
| `title`                                            | `title`                                                                   | 会话标题。首轮开始时发临时标题；配置了 `title.model` 时，`done` 之前再发一次正式标题。客户端只在当前标题为空或等于本次流的自动标题时替换；本轮任何手动改名都显式锁定，之后连改回临时标题、断线重连重放的自动标题都不再接受，新用户操作才清除锁定 |
| `done`                                             | `stopReason`、`replay`、`files`                                           | 正常结束                                                                                                                                                                                                                                         |
| `error`                                            | `kind`、`message`                                                         | 出错，流随即结束                                                                                                                                                                                                                                 |

- `index` 在一轮之内连续递增。pi-ai 每次调模型给出的 `contentIndex` 都从 0 开始，后端要换算。
- `done.stopReason` 有三种。`end_turn` 是模型给出了回答，`max_tokens` 是达到输出上限，`max_steps` 是达到单轮步数上限。达到步数上限，或者模型的输出被截断却带着工具调用时，后端再调一次模型让它直接给出结论，说明写在工具结果里，工具定义不撤（原因见 [12-m2-tools-search.md](12-m2-tools-search.md) 的「联网关着时」）。
- `done.files` 是本轮在工作区里新增或修改的文件，每项是 `{ path, size, mtime }`。
- 这一轮在后端跑完，浏览器断开不影响它。用户点停止时后端才中止这一轮：流直接结束，不发 `done`，回复记成已停止并写进会话。停止走 `POST /api/chat/:turnId/stop`。断开、刷新之后怎么接上见 [19-backend-sessions.md](19-backend-sessions.md)。
- `error.kind` 有这几种：`model_not_found`、`provider_unconfigured`、`provider_auth`、`rate_limited`、`provider_error`、`network`、`context_overflow`、`bad_request`、`sandbox_unavailable`、`search_unavailable`、`internal`。
- HTTP 状态码 401 只表示需要登录本站。模型供应商的鉴权失败走流里的 `error`，`kind` 是 `provider_auth`。

响应头带 `Cache-Control: no-cache, no-transform` 和 `X-Accel-Buffering: no`。每 15 秒发一条 SSE 注释作心跳，避免反向代理缓冲或掐断连接。

### 工具事件

M2 起有联网的两个工具，细节见 [12-m2-tools-search.md](12-m2-tools-search.md)。

- `tool_start` 在参数校验通过之后才发。没通过校验的调用（未知工具、参数不合法）没有事件，只给模型一条错误结果。
- 工具调用块的 `index` 是它的 `contentIndex` 首次出现时分配到的序号，`tool_start`、`tool_update`、`tool_end` 用同一个。
- `web_search`：`input` 是 `{ query }`。成功时 `tool_end` 的 `sources` 是结果数组，没有结果是空数组，`pages` 为 `null`。失败或超时时 `status` 是 `error` 或 `timeout`，`sources` 是空数组。
- `web_fetch`：`input` 是 `{ url }`。成功时 `pages` 是 `[{ url, title }]`，`url` 是去掉 `#片段` 的请求网址，`sources` 为 `null`。失败时 `pages` 是空数组。
- 联网工具不发 `tool_update`，`exitCode` 是 `null`。`output` 成功时是空字符串，失败时是一句说明。
- 搜索密钥无效或余额不足时，先发当前工具的 `tool_end`（`status` 为 `error`），再发 `kind` 为 `search_unavailable` 的 `error`。

### 沙箱工具的事件

M3 起有沙箱的五个工具，什么时候声明给模型见 [18-on-demand-loading.md](18-on-demand-loading.md)。

- `bash`：`input` 是 `{ command, timeout? }`，`timeout` 是秒。执行期间发 `tool_update`，`output` 是 stdout 和 stderr 按先后合并的增量。`tool_end` 的 `exitCode` 是退出码：是 0 时 `status` 为 `done`，不是 0 时为 `error`；超过 `timeout` 被终止时 `status` 为 `timeout`、`exitCode` 为 `null`。`output` 是合并后的完整输出，超过 64 KB 时保留开头和结尾。
- `list_dir`、`read_file`、`write_file`、`create_sandbox`：`input` 分别是 `{ path? }`、`{ path, offset?, limit? }`、`{ path, content }` 和 `{}`。不发 `tool_update`，成功时 `output` 为空字符串，失败时是一句说明，`exitCode` 为 `null`。
- 五个工具的 `sources` 和 `pages` 都是 `null`。
- 用户点停止时，后端杀掉沙箱里正在运行的进程，不发 `tool_end`。

## 历史回放（replay）

一轮正常结束时，后端把这一轮实际发给 pi-ai 的消息原样放进 `done.replay`。调过工具的一轮里，下面两类按顺序交替出现：

- 模型的输出块：正文、带签名的思考块、工具调用（含签名）。
- 工具结果：`{ role: 'toolResult', toolCallId, toolName, content, isError }`，内容在产生时就已截断，搜索摘要 800 字，网页正文约 32 KB。

后端把它存在会话里那条回复的 `replay` 上，下一轮原样带回，用它重建 `Context.messages`，签名不会丢，Anthropic、Gemini 这些要求回传思考签名的接口也能续上。前端把它当作不透明数据，不需要理解里面的内容。

有一个例外：这一轮联网关着时，用过工具的历史轮次只用 `text` 重建，不回放工具块。所以 `ChatTurn.assistant.text` 不能省，要和回答的正文一致（不带 `[citation:N]`）。

replay 里每个工具调用都必须有对应的结果，顺序和调用一致。这是各家接口的共同要求。

## 其余接口

| 方法与路径                                                                               | 用途                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /s/:id`                                                                             | 前端路由：返回 `index.html`，会话 id 直接写在地址里，见 [22-session-url.md](22-session-url.md)                                                                                                                                                            |
| `GET /api/status`                                                                        | 登录状态 `{ authRequired, loggedIn }`。`users.json` 里没有用户时 `authRequired` 为 false，所有接口都不需要登录；有用户时按令牌判断，见 [29-multi-user.md](29-multi-user.md)                                                                               |
| `POST /api/auth/login`、`POST /api/auth/logout`                                          | 登录、登出                                                                                                                                                                                                                                                |
| `POST /api/chat/:turnId/stop`                                                            | 停止一轮生成                                                                                                                                                                                                                                              |
| `GET /api/sessions/:id/stream`                                                           | 接上这个会话正在进行的生成，SSE。没有进行中的一轮时返回 404，见 [19-backend-sessions.md](19-backend-sessions.md)                                                                                                                                          |
| `GET /api/models`                                                                        | 供应商和模型列表，以及搜索、语音是否可用。只有名字，没有 id，见 [23-model-names.md](23-model-names.md)。每个模型带 `levels`（支持的思考档位）、`canDisable`（思考能否关掉）、`available`（密钥是否配齐），形状见 `shared/protocol.ts` 的 `ModelsResponse` |
| `GET /api/sessions`                                                                      | 会话摘要列表                                                                                                                                                                                                                                              |
| `GET /api/sessions/:id`                                                                  | 读取整份会话，不存在时返回 404                                                                                                                                                                                                                            |
| `POST /api/sessions/:id/select`                                                          | 切换消息版本，返回改完的会话                                                                                                                                                                                                                              |
| `PATCH /api/sessions/:id`                                                                | 改标题，不存在时返回 404                                                                                                                                                                                                                                  |
| `DELETE /api/sessions/:id`                                                               | 删除会话，同时清理附件、沙箱容器和工作区                                                                                                                                                                                                                  |
| `PUT /api/files/:id`、`GET /api/files/:id`                                               | 附件内容                                                                                                                                                                                                                                                  |
| `POST /api/imports` 及其下的 `sessions`、`files`、`commit`                               | 导入历史用的暂存区，见 [14-m4-storage.md](14-m4-storage.md)                                                                                                                                                                                               |
| `GET /api/workspaces/:sessionId/file?path=`                                              | 下载工作区里的文件                                                                                                                                                                                                                                        |
| `GET /api/memory`、`POST /api/memory`、`PATCH /api/memory/:id`、`DELETE /api/memory/:id` | 用户记忆的查看、添加、修改和删除，见 [16-m5-memory.md](16-m5-memory.md)                                                                                                                                                                                   |
| `POST /api/speech/asr`、`POST /api/speech/tts`                                           | 语音识别和合成，后端转发到 DeepSeek                                                                                                                                                                                                                       |

### 会话存储

M4 起会话存在服务器上，由后端掌管。存储的规则和导入的接口见 [14-m4-storage.md](14-m4-storage.md)，操作和一轮生成的过程见 [19-backend-sessions.md](19-backend-sessions.md)。

- 前端只发操作，不发整份会话，没有版本号。
- `GET /api/sessions/:id/stream` 接上这个会话进行中的一轮，事件从头重发。没有进行中的一轮时返回 404。
- 同一个会话同一时间只允许一轮生成。

### 附件

`PUT /api/files/:id` 的请求体是文件的原始字节。`id` 就是请求里 `fileId` 用的值：字母或数字开头，之后是字母、数字、`_` `.` `:` `-`，最长 128。文件名和类型放在请求头里：

- `X-File-Name`：文件名，`encodeURIComponent` 编码。后端只取其中的文件名部分，丢掉目录。
- `Content-Type`：文件的 MIME，浏览器给不出时用 `application/octet-stream`。

成功返回 204，同一个 `id` 再传一次就覆盖。超过 64 MB 返回 413，缺 `X-File-Name` 或者 `id` 不合法返回 400。`GET /api/files/:id` 返回内容，`Content-Type` 用上传时的值，不存在时返回 404。两者都带 `X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: sandbox`。

### 下载工作区里的文件

`GET /api/workspaces/:sessionId/file?path=`，`path` 是相对工作区根目录的路径，例如 `output/chart.png`。后端不自己拼这个路径，交给沙箱容器里的程序去读，输出直接接到响应上。

- 响应头带 `Content-Security-Policy: sandbox`、`X-Content-Type-Options: nosniff` 和 `Cache-Control: no-store`。模型生成的 HTML 或 SVG 在本站域名下打开时跑不了脚本。
- `Content-Type` 按扩展名从白名单里取，不看内容。图片和 PDF 用 `Content-Disposition: inline` 直接显示，其余作为附件下载。
- 文件不存在返回 404，沙箱不可用返回 503（`kind` 为 `sandbox_unavailable`）。容器闲置停掉后会先启动再读。

### 沙箱不可用

`GET /api/models` 不带沙箱可用性，`TurnSettings.tools` 只有 `web`。Docker 不可用或镜像不存在时，这一轮是「无」模式：不声明沙箱工具，系统提示词里写明原因，见 [18-on-demand-loading.md](18-on-demand-loading.md)。请求里有读不进上下文的附件时，这一轮以 `sandbox_unavailable` 结束。

普通接口出错时响应体是 `{ error: { message, kind? } }`。`POST /api/chat` 的请求体不合法时在开流之前回 400；受理之后的问题（模型不存在、供应商没配密钥、调用出错）都在流里用 `error` 事件报告。
