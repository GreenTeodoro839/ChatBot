# 前后端协议

前端一律请求同源 `/api/*`，带登录 Cookie。聊天是 `POST /api/chat`，用 SSE 流式返回。前端现有的 SSE 解析器 `src/services/api/sse.ts` 不用改。

## 聊天请求

```ts
type ChatRequest = {
  sessionId: string
  replyId: string
  model: { provider: string; id: string }
  reasoning: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  tools: { web: boolean; sandbox: boolean }
  sandboxNetwork: boolean
  client: { timeZone: string; locale: string; location: string | null }
  history: ChatTurn[]
  question: ChatQuestion
}

type ChatTurn = {
  user: ChatQuestion
  assistant: { replay: ReplayItem[] | null; text: string } | null
}

type ChatQuestion = {
  text: string
  images: { fileId: string; mimeType: string }[]
  files: { fileId: string; name: string; size: number }[]
}
```

- `history` 是当前分支上、本次提问之前的所有轮次。重新生成和编辑提问时，前端传截断后的路径，和现在 `regenerateReply`、`editMessage` 的做法一致。
- 没有走完的轮次（出错、中途停止）`replay` 为 `null`，后端只用 `text` 重建上下文。

## 流式事件

每条 SSE 的 `data` 是一个带 `type` 字段的 JSON。`index` 是这一块在回答里的序号，前端据此把增量归并到对应的块。

| 事件 | 其余字段 | 说明 |
| --- | --- | --- |
| `start` | `model` | 请求已受理 |
| `thinking_start`、`thinking_delta`、`thinking_end` | `index`、`delta` | 思考内容 |
| `text_start`、`text_delta`、`text_end` | `index`、`delta` | 正文 |
| `tool_start` | `index`、`toolCallId`、`tool`、`input` | 开始执行工具 |
| `tool_update` | `index`、`output` | 输出的增量，命令行实时滚动用 |
| `tool_end` | `index`、`status`、`exitCode`、`durationMs`、`output`、`sources`、`pages` | `status` 是 `done`、`error` 或 `cancelled`；`output` 已截断 |
| `usage` | `input`、`output`、`cacheRead`、`cacheWrite`、`cost` | 本轮累计用量 |
| `title` | `title` | 会话标题，首轮出现 |
| `done` | `stopReason`、`replay`、`files` | 正常结束 |
| `error` | `kind`、`message` | 出错，流随即结束 |

- `done.stopReason` 有三种：`end_turn` 是模型给出了回答，`max_tokens` 是达到输出上限，`max_steps` 是达到单轮步数上限。
- `done.files` 是本轮在工作区里新增或修改的文件，每项是 `{ path, size, mtime }`。
- 用户点停止或断开连接时，后端中止这一轮，流直接结束，不发 `done`，前端把回复标成已停止。
- `error.kind` 有这几种：`provider_auth`、`rate_limited`、`provider_error`、`network`、`context_overflow`、`bad_request`、`sandbox_unavailable`、`search_unavailable`、`internal`。

响应头带 `Cache-Control: no-cache` 和 `X-Accel-Buffering: no`。每 15 秒发一条 SSE 注释作心跳，避免反向代理缓冲或掐断连接。

## 历史回放（replay）

一轮正常结束时，后端把这一轮实际发给 pi-ai 的消息原样放进 `done.replay`，包括两类：

- 模型的输出块：正文、带签名的思考块、工具调用（含签名）。
- 工具结果：`{ role: 'toolResult', toolCallId, toolName, content, isError }`，内容在产生时就已截断到约 16 KB。

前端把它当作不透明数据存在 `AssistantMessage.replay` 上，下次请求原样带回。后端用它重建 `Context.messages`，签名不会丢，Anthropic、Gemini 这些要求回传思考签名的接口也能续上。前端不需要理解里面的内容。

## 其余接口

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/status` | 是否需要登录。不需要登录 |
| `POST /api/auth/login`、`POST /api/auth/logout` | 登录、登出 |
| `GET /api/models` | 供应商和模型列表，以及搜索、沙箱、语音是否可用 |
| `GET /api/sessions` | 会话摘要列表 |
| `GET /api/sessions/:id` | 读取整份会话 |
| `PUT /api/sessions/:id` | 整份保存，带递增版本号 |
| `PATCH /api/sessions/:id` | 改标题 |
| `DELETE /api/sessions/:id` | 删除会话，同时清理附件、沙箱容器和工作区 |
| `PUT /api/files/:id`、`GET /api/files/:id` | 附件内容 |
| `POST /api/history/replace` | 用一批会话和附件原子替换全部历史，导入 ZIP 和删除全部都用它 |
| `GET /api/workspaces/:sessionId/file?path=` | 下载工作区里的文件 |
| `POST /api/speech/asr`、`POST /api/speech/tts` | 语音识别和合成，后端转发到 DeepSeek |
