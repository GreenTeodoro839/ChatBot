# M1 登录和多模型对话

目标：能登录，选一个模型流式对话，开关深度思考，停止、重新生成、编辑提问都可用。

本阶段没有工具。附件和语音按钮暂时隐藏。聊天记录仍存在浏览器里，M4 才迁到后端。

动手前先读 [30-pi-ai.md](30-pi-ai.md)，pi-ai 的接口和坑都在那里。

## 后端

- `server/src/config.ts`、`config.example.yaml`：见 [01-architecture.md](01-architecture.md) 的「配置」。
- `server/src/http/*`：基于 Hono。JSON 请求体（上限放大到 64 MB，整份会话会走这里）、原始字节请求体、Cookie、静态文件（`index.html` 不缓存，带哈希的资源长缓存）、SSE 写出和断连检测。
- `server/src/auth.ts`：口令登录。Cookie 里放随机的令牌，`HttpOnly`、`SameSite=Strict`，走 HTTPS 时加 `Secure`。登录失败有限速，写操作校验 `Origin`。
- `server/src/providers/*`：把配置里的供应商注册进 pi-ai，提供 `GET /api/models`。每个模型带上它支持的思考档位，前端据此决定开关能不能用。
- `server/src/chat/*`：系统提示词（从简）、历史到 pi-ai 上下文的转换、流式循环（只出文字和思考）、`POST /api/chat`。错误按 [02-protocol.md](02-protocol.md) 里的 `error.kind` 归类。
- `shared/protocol.ts`：前后端共用的协议类型。
- `server/src/main.ts`：读配置、启动服务。

## 前端

先读 [01-architecture.md](01-architecture.md) 的「前端硬性约束」。

要改的文件：

- 重写 `src/services/api/client.ts`，删除 `parseEvent.ts`，精简 `errors.ts`（去掉 DeepSeek 的 400 文案正则）。
- 新增 `src/services/auth.ts`（登录状态）、`src/services/capabilities.ts`（模型列表和能力）。
- 新增 `src/components/auth/LoginScreen.tsx`。`App.tsx` 在未登录时渲染它，登录成功后调用 `initChat()`。登录页用现有的输入框样式变量（`--dsw-specific-login-input`）和 `Button`。
- `src/services/settings.ts`：去掉 `apiKey`，加默认模型。
- `src/services/chat/types.ts`：`model` 改成 `{ provider, id }`（2026-11-30 起是 `{ provider, name }`，见 [23-model-names.md](23-model-names.md)）。回答上的 `prefix`、`latestReminder` 两个字段去掉。
- `src/services/chat/reply.ts`：`applyEvent` 按新事件重写。删 `canContinueReply`。`toRequestMessages` 改为生成 `ChatRequest`。
- `src/services/chat/store.ts`：`streamReply` 重写。删除 `continueReply`、`retryUpload`、Files API 补传（`ensureServerId`、`prepareFiles`、`reuploadInvalidatedFiles`）和写死的 `SYSTEM_PROMPT`。标题改为接收后端的 `title` 事件。
- `src/services/chat/latestReminder.ts` 保留。每次请求前用 `createLatestReminder()` 算出日期、星期、位置这些信息，放进 `client.reminder`。
- 深度思考开关：模型关不掉思考时禁用。打开时请求里带它支持的档位，关着时 `reasoning` 传 `'off'`。
- `src/components/settings/*`：删除 `ApiKeyField.tsx`、`useApiKeyForm.ts`、`settingsDialogState.ts` 里的 `ensureApiKey`，以及各处对它的调用。
- 新增 `src/components/chatInput/ModelPicker.tsx`：放在 `ChatInput.tsx` 里 `.toggles` 的最前面，外观和现有的「深度思考」「智能搜索」开关一致（`.toggle`、`.selected`），菜单用现有的 `Menu` 组件，按供应商分组。
- `src/components/messages/AssistantMessage.tsx`：去掉充值、换 Key、「继续生成」。`MessageList.tsx` 去掉 `uploadRetryId`。
- `src/services/chat/describe.ts`：改用后端传回的 `error.kind`。
- `src/i18n/{zh,en}.ts`：删 Key、充值相关的文案，加登录、模型、错误的文案。改 `appName` 和 `index.html` 的标题。
- `ChatInput.tsx` 暂时隐藏附件按钮和 `VoiceButton`。`AssistantMessage.tsx` 暂时隐藏 `ReadAloudButton`。

## 验证

`pnpm type`、`pnpm lint` 通过。浏览器里逐项确认：登录、登出；用 `deepseek-flash` 流式对话；开关深度思考，确认关着时没有思考块；停止；重新生成；编辑提问；切换到 `deepseek-v4-pro`；页面观感和改造前一致。

## 实现后记

2026-11-28 完成。计划里没写细、实现时定下来的几点：

- **深度思考的档位**：默认档位是 `GET /api/models` 的 `levels[0]`，优先 `high`，其次 `medium`、`low`，理由见 [30-pi-ai.md](30-pi-ai.md)。有两个以上档位的模型，胶囊右侧多一个小箭头：点主体还是一键开关，点箭头弹出菜单选档位或关闭。档位偏好存在浏览器里，当前模型不支持时回退到默认档位；菜单里从低到高排。生效的不是默认档位时，胶囊文字是「深度思考 · 最高」。只有一个档位的模型保持普通开关。
- **「智能搜索」开关**：`web.available` 为 false 时禁用，tooltip 写「联网搜索暂未接入」。M2 的后端把它改成 true 就能用，前端不用再动。
- **退出登录**：放在设置弹窗「通用设置」的最下面，只在需要登录时出现。
- **模型菜单**：扩展现有的 `Menu` 组件，加了可选的分组、向上展开和限高滚动。原有调用方不传这些选项，行为不变。`anchored.ts` 的限高分支改成按 `align` 对齐，`Select` 用的是 `end`，结果和原来一样。
- **旧会话**：DeepSeek 版本存在浏览器里的会话在读取时归一化（`branches.ts` 的 `normalizeSession`）。补上 `replay: null`，旧的错误类型和用量字段做映射；回答的 `model` 只认 `{ provider, name }`，别的形状读成 null。
- **流式期间落盘**：每 500 毫秒保存一次。只在页面关闭时保存的话，刷新时异步写入来不及完成，已输出的内容会丢。
- **附件和语音**：`ChatInput.tsx` 里用 `ATTACHMENTS_ENABLED`、`VOICE_ENABLED` 两个常量关掉，朗读按钮按 `speech.available` 隐藏。M3、M6 接到后端后改回。
- **后端**：
  - 登录 Cookie 是无状态的签名令牌，后端重启后仍然有效，换口令后全部失效。登录失败按来源地址限速，10 分钟内 10 次。
  - 没配口令时不需要登录，所有接口直接可用。
  - 系统提示词写明模型名和提供方。不写的话 `deepseek-flash` 会把自己说成别家的模型。
  - `limits.idleMs`（默认 10 分钟）：上游这么久没有任何输出，就中止这一轮并报错。
  - `server/src/` 下是 `main.ts`、`config.ts`、`auth.ts`、`log.ts`，以及 `http/`（路由、SSE、请求体、Origin、静态文件）、`chat/`（流式循环、上下文、错误归类、请求体校验、标题、进行中的轮次）、`providers/`（注册表、模型默认值）。
  - 测试在 `server/test/`。`fake-upstream.ts` 是按 Anthropic Messages 协议回放的本地假上游，端到端测试不依赖真实接口。

[20-verification.md](20-verification.md) 的第 1 到 5、15 到 17 条已在浏览器里走通。有两处和改造前一样，没有动：没有思考块的回答停止后不显示「已停止」字样；刷新后回到新建对话页，不自动打开上次的会话。
