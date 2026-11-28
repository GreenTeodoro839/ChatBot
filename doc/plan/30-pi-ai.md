# pi-ai 使用笔记

后端通过 `@earendil-works/pi-ai` 调模型。下面是实现时要照着用的接口和容易踩的坑。

来源有两处：本机 pi 安装里的 1.6.0 源码，以及把 npm 上的 1.7.0 和 1.6.0 做的对比。1.7.0 发布于 2026-11-27，没有删除任何接口，只有新增。后端在 `package.json` 里把版本钉死在 1.7.0，动手时再对着安装后的 `.d.ts` 核对一遍。

## 注册供应商

```ts
import {
  createModels,
  createProvider,
  InMemoryCredentialStore,
  type Api,
  type Model,
} from '@earendil-works/pi-ai'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'

const credentials = new InMemoryCredentialStore()
await credentials.modify(id, () => ({ type: 'api_key', key }))

const models: Model<Api>[] = [] // 配置里写明的模型，或内置目录里的模型
const registry = createModels({ credentials })
registry.setProvider(
  createProvider({
    id,
    name,
    baseUrl,
    auth: {
      apiKey: {
        name,
        resolve: async ({ credential }) =>
          credential?.key ? { auth: { apiKey: credential.key }, source: 'config' } : undefined,
      },
    },
    models,
    api: openAICompletionsApi(), // 用到几种协议就给几项，按协议 id 分组
  })
)
```

- `createModels()` 返回的是空集合，必须自己 `setProvider`。
- 内置目录在子路径 `providers/all`（`getBuiltinProviders()`、`getBuiltinModels(id)`），主入口不导出它。目录是发布时的快照。
- 协议适配器从 `@earendil-works/pi-ai/api/<协议id>.lazy` 引入，按需加载。
- 供应商没配密钥时，`resolve` 返回 `undefined`。调用前用 `models.getModel()` 和 `models.checkAuth()` 先检查，否则错误只是一句文字。
- 模型列表自动发现是可选功能：`models: []` 加上 `fetchModels: async ({ credential, signal }) => [...]`，再 `await registry.refresh({ providers: [id] })`。要配一个落盘的 `ModelsStore`。

## 调用

`models.streamSimple(model, { systemPrompt, messages, tools }, options)` 返回一个异步迭代的事件流。`await stream.result()` 拿到最终的 `AssistantMessage`。

- `options` 里用得到的有 `reasoning`、`signal`、`maxTokens`、`timeoutMs`、`maxRetries`、`sessionId`。建议 `timeoutMs: 60000`、`maxRetries: 1`。
- 事件有 `start`、`text_start|delta|end`、`thinking_start|delta|end`、`toolcall_start|delta|end`、`done`、`error`。`done.reason` 是 `stop`、`length`、`toolUse` 之一。
- 事件里的 `contentIndex` 每次调模型都从 0 重新开始。发给前端之前要换算成一轮之内连续的块序号。
- 工具是 `{ name, description, parameters }`，`parameters` 是普通的 JSON Schema。不要设 `constrainedSampling`。`compat.supportsStrictMode` 不确定时不要设。
- 工具参数用 `validateToolCall(tools, toolCall)` 校验和修正，未知工具或 JSON 不合法会抛错。到 `toolcall_end` 参数才是完整的。

## 深度思考

- 不传 `reasoning` 时，`anthropic-messages` 适配器会显式发 `thinking: { type: "disabled" }`。DeepSeek 默认开启思考，所以开关关着时就不要传。
- 开关打开时，用 `getSupportedThinkingLevels(model)` 取它支持的第一个档位，顺序是 medium、high、low、xhigh、max、minimal。
- `model.reasoning` 为 `false` 的模型会忽略 `reasoning`。`thinkingLevelMap.off` 是 `null` 的模型（例如 GLM-5.3）关不掉思考，界面上要把开关禁用。
- 经由网关接入的模型，pi-ai 会按 `provider` 和 `baseUrl` 猜兼容性参数，猜不准。所以配置里的 `compat` 要能原样透传，见 [01-architecture.md](01-architecture.md) 的「配置」。

## 出错

出错不抛异常。最终消息的 `stopReason` 是 `error`，`errorMessage` 是说明。

- 超出上下文：`isContextOverflow(msg, model.contextWindow)`。
- 可以重试的瞬时错误：`isRetryableAssistantError(msg)`。余额和计费错误返回 `false`。
- 鉴权和限流没有现成的助手。`errorMessage` 以状态码开头，用 `/^\s*(\d{3})\b/` 取。

## 回放

回放数据的结构见 [02-protocol.md](02-protocol.md) 的「历史回放」。重建时注意：

- 输入的 assistant 消息会读到 `role`、`content`、`api`、`provider`、`model`、`stopReason`、`usage`、`timestamp`。保存时把模型返回的消息原样存下，去掉 `diagnostics` 就行。
- 签名字段必须原样过 JSON：`thinkingSignature`、`textSignature`、`thoughtSignature`、`redacted`。
- 思考块只对同一个 `provider`、`api`、`model` 回放。换了模型时，pi-ai 会自动丢掉别的模型的思考。
- `stopReason` 是 `error` 或 `aborted` 的 assistant 消息，pi-ai 在输入时会丢弃。中途停止的轮次要重建成 `stopReason: 'stop'` 的纯文本消息。
- 工具结果是 `{ role: 'toolResult', toolCallId, toolName, content, isError, timestamp }`。每个工具调用都要有一条结果，顺序和调用一致，紧跟在它的 assistant 消息后面。不要带 `details` 和 `usage`。
- 校验失败、超时、中止、退出码非零，`isError` 都要是 `true`，原因写在 `content[0].text`。
- 模型以 `length` 结束却带着工具调用时，参数可能是截断的。不要执行，给每个调用返回一条错误结果。

## 图片

`ImageContent` 是 `{ type: 'image', data: base64, mimeType }`，放在 `UserMessage.content` 里。不支持图片的模型会自动换成占位文本。

适配器不会缩放图片，所以沿用前端的缩放，长边上限从 4096 降到 2000（DeepSeek 目录里的上限）。先不要把图片放进工具结果，否则会以 base64 存进会话文件。
