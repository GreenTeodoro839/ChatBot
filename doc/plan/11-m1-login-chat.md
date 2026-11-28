# M1 登录和多模型对话

目标：能登录，选一个模型流式对话，开关深度思考，停止、重新生成、编辑提问都可用。

本阶段没有工具。附件和语音按钮暂时隐藏。聊天记录仍存在浏览器里，M4 才迁到后端。

## 后端

- `server/src/config.ts`、`config.example.yaml`：见 [01-architecture.md](01-architecture.md) 的「配置」。
- `server/src/http/*`：路由用 `URLPattern`；JSON 请求体（上限放大到 64 MB，整份会话会走这里）；原始字节请求体；Cookie 解析；静态文件（按扩展名给 MIME 类型，带哈希的资源设长缓存）；SSE 写出和断连检测。
- `server/src/auth.ts`：口令登录，签名 Cookie（HttpOnly、SameSite=Strict，走 HTTPS 时加 `Secure`），登录失败限速，写操作校验 `Origin`。
- `server/src/providers/*`：把配置里的供应商注册进 pi-ai，提供 `GET /api/models`。
- `server/src/chat/*`：系统提示词、历史到 pi-ai 上下文的转换、流式循环（只出文字和思考）、`POST /api/chat`。
- `server/src/main.ts`：读配置、启动服务。

### pi-ai 要点

以下来自本机安装的 1.6.0 源码。后端实际安装的是 1.7.0，一律以安装后的 `.d.ts` 为准。

- `createModels()` 返回一个空的集合，要用 `setProvider(createProvider(...))` 把供应商加进去。内置目录在子路径 `@earendil-works/pi-ai/providers/all`（`builtinProviders()`、`getBuiltinModels(provider)`），主入口不导出它。
- `createProvider({ id, name, baseUrl, auth, models, fetchModels, api })`。`auth` 的形状是 `{ apiKey: { name, resolve } }`，`resolve` 返回配置里的密钥。协议适配器从 `@earendil-works/pi-ai/api/<协议id>.lazy` 引入，例如 `openAICompletionsApi()`、`anthropicMessagesApi()`。
- 调用是 `models.streamSimple(model, { systemPrompt, messages, tools }, { reasoning, signal, maxTokens })`。返回一个异步迭代的事件流，`await stream.result()` 拿到最终的 `AssistantMessage`。
- 事件有 `start`、`text_start|delta|end`、`thinking_start|delta|end`、`toolcall_start|delta|end`、`done`（`reason` 是 `stop`、`length`、`toolUse` 之一）、`error`。
- 不传 `reasoning` 时，`anthropic-messages` 适配器会显式发 `thinking: { type: "disabled" }`。DeepSeek 默认开启思考，所以「深度思考」关着时就不要传。
- 出错不抛异常：最终消息的 `stopReason` 是 `error`，`errorMessage` 是说明。判断是否超出上下文用 `utils/overflow` 里的助手。
- 回放用的消息结构见 [02-protocol.md](02-protocol.md) 的「历史回放」。重建 assistant 消息时至少要有 `role`、`content`、`api`、`provider`、`model`、`usage`、`stopReason`、`timestamp`。

## 前端

先读 [01-architecture.md](01-architecture.md) 的「前端硬性约束」。

要改的文件：

- 重写 `src/services/api/client.ts`，删除 `parseEvent.ts`，精简 `errors.ts`（去掉 DeepSeek 的 400 文案正则）。
- 新增 `src/services/auth.ts`（登录状态）、`src/services/capabilities.ts`（模型列表和能力）。
- 新增 `src/components/auth/LoginScreen.tsx`，`App.tsx` 在未登录时渲染它。登录页用现有的输入框样式变量（`--dsw-specific-login-input`）和 `Button`。
- `src/services/settings.ts`：去掉 `apiKey`，加默认模型。
- `src/services/chat/types.ts`：`model` 改成 `{ provider, id }`，去掉 `latestReminder`、`prefix`。
- `src/services/chat/reply.ts`：`applyEvent` 按新事件重写；删 `canContinueReply`；`toRequestMessages` 改为生成 `ChatRequest`。
- `src/services/chat/store.ts`：`streamReply` 重写。删除 `continueReply`、`retryUpload`、Files API 补传（`ensureServerId`、`prepareFiles`、`reuploadInvalidatedFiles`）和写死的 `SYSTEM_PROMPT`。标题改为接收后端的 `title` 事件。删除 `src/services/chat/latestReminder.ts`。
- `src/components/settings/*`：删除 `ApiKeyField.tsx`、`useApiKeyForm.ts`、`settingsDialogState.ts` 里的 `ensureApiKey`，以及各处对它的调用。
- 新增 `src/components/chatInput/ModelPicker.tsx`：放在 `ChatInput.tsx` 里 `.toggles` 的最前面，外观和现有的「深度思考」「智能搜索」开关一致（`.toggle`、`.selected`），菜单用现有的 `Menu` 组件，按供应商分组。
- `src/components/messages/AssistantMessage.tsx`：去掉充值、换 Key、「继续生成」。`MessageList.tsx` 去掉 `uploadRetryId`。
- `src/services/chat/describe.ts`：改用后端传回的 `error.kind`。
- `src/i18n/{zh,en}.ts`：删 Key、充值相关的文案，加登录、模型、错误的文案。改 `appName` 和 `index.html` 的标题。
- `ChatInput.tsx` 暂时隐藏附件按钮和 `VoiceButton`；`AssistantMessage.tsx` 暂时隐藏 `ReadAloudButton`。

## 验证

`pnpm type`、`pnpm lint` 通过。浏览器里逐项确认：登录、登出；用 `deepseek-flash` 流式对话；开关深度思考，确认关着时没有思考块；停止；重新生成；编辑提问；切换到 `deepseek-v4-pro`；页面观感和改造前一致。
