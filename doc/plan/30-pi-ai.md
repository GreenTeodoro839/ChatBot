# pi-ai 使用笔记

后端通过 `@earendil-works/pi-ai` 调模型。下面是实现时要照着用的接口和容易踩的坑。

来源有两处：本机 pi 安装里的 1.6.0 源码，以及把 npm 上的 1.7.0 和 1.6.0 做的对比。1.7.0 发布于 2026-11-27，没有删除任何接口，只有新增。后端在 `package.json` 里把版本钉死在 1.7.0。2026-11-28 已对着安装后的 1.7.0 的 `.d.ts` 逐条核对，并用 DeepSeek 的 Anthropic 兼容端点实测过，下面是核对后的内容。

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
- 请求用的是 `model.baseUrl`，`createProvider` 里的 `baseUrl` 只是元数据。所以每个模型都要写上 `baseUrl`。
- `compat` 挂在每个 `Model` 上，`createProvider` 没有这个参数。`Model` 也没有 `options` 字段。
- `getModel()` 不检查鉴权，没配密钥也照样返回模型。供应商配没配密钥用 `checkAuth()` 判断，没配时它返回 `undefined`。不先检查的话，错误只是流里的一句文字（`Provider is not configured: <id>`）。
- 内置目录里 DeepSeek 的两个模型走的是 `openai-completions`，地址是 `https://api.deepseek.com`。我们走 Anthropic 兼容端点，不能原样复用，只抄数值：`contextWindow` 和 `maxTokens` 两个模型都是 1,000,000 和 384,000；`thinkingLevelMap` 里 `deepseek-flash` 支持 low、high、max，`deepseek-v4-pro` 支持 high、max。
- 模型列表自动发现是可选功能：`models: []` 加上 `fetchModels: async ({ credential, signal }) => [...]`，再 `await registry.refresh({ providers: [id] })`。要配一个落盘的 `ModelsStore`。

## 调用

`models.streamSimple(model, { systemPrompt, messages, tools }, options)` 返回一个异步迭代的事件流。`await stream.result()` 拿到最终的 `AssistantMessage`。

- `options` 里用得到的有 `reasoning`、`signal`、`maxTokens`、`timeoutMs`、`maxRetries`、`sessionId`。
- `timeoutMs` 只是等响应头的超时，拿到响应头之后就不再计时，所以 60000 不会掐断长回答。响应头之后的停滞由后端自己的 `limits.idleMs`（默认 10 分钟）兜底。
- 事件有 `start`、`text_start|delta|end`、`thinking_start|delta|end`、`toolcall_start|delta|end`、`done`、`error`。`done.reason` 是 `stop`、`length`、`toolUse`、`deferred` 之一。
- 事件里的 `contentIndex` 每次调模型都从 0 重新开始，正文、思考、工具调用共用。发给前端之前要换算成一轮之内连续的块序号。`*_start` 时块还是空的，`*_end` 的内容才是完整的。
- `maxTokens` 在开着思考时不是硬上限，pi-ai 会把思考的预算加上去（传 200、档位 low 时发出的是 2248）。不传时发的是模型自己的 `maxTokens`。
- 工具是 `{ name, description, parameters }`，`parameters` 是普通的 JSON Schema。不要设 `constrainedSampling`。`compat.supportsStrictMode` 不确定时不要设。
- 工具参数用 `validateToolCall(tools, toolCall)` 校验，未知工具或 JSON 不合法会抛错。它返回的是按 schema 修正后的 `arguments`（例如把 `"2"` 转成数字），不是修正后的工具调用。到 `toolcall_end` 参数才是完整的。

## 工具调用

M2 起用到。2026-11-28 对着 1.7.0 的 `.d.ts` 核对，并用 DeepSeek 的两个模型在思考开和关两种情况下实测过。

- 工具放在 `context.tools` 里传给 `streamSimple`。不传就是这次调用不带工具；`options.toolChoice` 设成 `'none'` 也一样。
- 模型输出的工具调用块 `type` 是 `'toolCall'`，带 `id`、`name`、`arguments`，对应的 `stopReason` 是 `'toolUse'`。参数 JSON 不完整时 `arguments` 是 `{}`，原因在 `argumentsError` 里。
- `contentIndex` 就是这条消息 `content` 数组的下标，所以一次调用里思考、正文、工具调用共用一个序号。
- `validateToolCall` 从包的根入口导出。这些情况会抛错：工具名不在 `tools` 里、缺必填字段、`additionalProperties: false` 时多了字段、`argumentsError` 非空。数字和布尔的字符串会被强转成数字和布尔，传给字符串字段的数字也会强转成字符串。
- 思考开着时 DeepSeek 的端点有一条硬性要求：请求以工具结果结尾时，紧挨着的那条 assistant 消息如果带工具调用，就必须带着同一个模型产出的思考块，否则返回 400，报 `The content[].thinking in the thinking mode must be passed back to the API`。循环里回放的是模型的真实输出，天然满足；自己拼 assistant 消息的地方不要丢思考块。
- 换过模型的历史里，pi-ai 会丢掉别的模型的思考块（`api/transform-messages.js`）。实测只要那条带工具调用的消息不在请求末尾，端点照常接受。一轮之内模型不变，循环里碰不到这个问题。
- 思考块可能没有文字、只有签名，pi-ai 回放时照样带上。
- DeepSeek 的两个模型常在调用工具前先说一句话，并且一次给出两个调用，例如中英文各搜一次。按顺序执行、结果一起回给模型，实测被接受。模型也会主动去读搜索结果里的网址。
- 工具结果是错误时，模型会先告诉用户失败了，再换个查询重试。错误持续下去会一直重试到单轮步数上限。
- 没有声明工具的请求里，DeepSeek 的模型会按内置的搜索习惯行事。让它搜索，它可能在正文里伪造 `<tool_search>` 和 `<tool_result>`，或者写出 `<ds_safety>` 块；请求的消息里出现过工具调用而这次没有声明工具，它会把 DSML 工具调用标记当正文写出来，开着思考时实测 4 次全部如此。所以消息里有过工具调用就必须声明工具；联网关着时不回放工具块，并在系统提示词里写明不能联网。细则见 [12-m2-tools-search.md](12-m2-tools-search.md) 的「联网关着时」。
- `toolChoice: 'none'` 在 DeepSeek 的 Anthropic 兼容端点上等于让模型看不到工具，关思考时实测 3 次里有 2 次把调用写成正文，不能用。

## 深度思考

- 不传 `reasoning` 时，`anthropic-messages` 适配器会显式发 `thinking: { type: "disabled" }`，前提是 `model.reasoning` 为 true 且 `thinkingLevelMap.off` 不是 null。DeepSeek 默认开启思考，所以开关关着时就不要传。
- 不能传 `"off"`：`ThinkingLevel` 里没有这个值，传了会发出 `max_tokens: NaN`，思考也关不掉。
- `getSupportedThinkingLevels(model)` 返回的列表第一项是 `"off"`，后面是 minimal、low、medium、high、xhigh、max 里它支持的那些。列表里有 `"off"` 才关得掉思考，支持的档位是去掉 `"off"` 之后的部分。
- `model.reasoning` 为 `false` 的模型（例如 GPT-4.1）只返回 `["off"]`，会忽略 `reasoning`。`thinkingLevelMap.off` 是 `null` 的模型（例如 GLM-5.3）关不掉思考，界面上要把开关禁用。
- 开关打开时默认用 `high`。列表里第一个可用档位不一定是它（`deepseek-flash` 是 low），所以后端按 high、medium、low 的优先顺序挑，放进 `GET /api/models` 的 `levels[0]`。实测同一道推理题 low 和 high 都答对。
- 不传 `maxTokens` 时发的是模型自己的 `maxTokens`，DeepSeek 的两个模型都是 384000，Anthropic 兼容端点接受。
- 经由网关接入的模型，pi-ai 会按 `provider` 和 `baseUrl` 猜兼容性参数，猜不准。所以配置里的 `compat` 要能原样透传，见 [01-architecture.md](01-architecture.md) 的「配置」。

## 出错

出错不抛异常。最终消息的 `stopReason` 是 `error`，`errorMessage` 是说明。

- HTTP 错误的 `errorMessage` 以状态码开头，例如 `401 {"type":"error",...}`，用 `/^\s*(\d{3})\b/` 取。本地错误没有状态码：没配密钥是 `Provider is not configured: <id>`，网络不通是 `Connection error.: ...`，中止是 `This operation was aborted`。
- 超出上下文：`isContextOverflow(msg, model.contextWindow)`。
- 可以重试的瞬时错误：`isRetryableAssistantError(msg)`。余额和计费错误返回 `false`。
- 鉴权和限流没有现成的助手，按状态码分。
- 中止后 `result()` 照常返回，`stopReason` 是 `aborted`，已收到的内容都在。

## 回放

回放数据的结构见 [02-protocol.md](02-protocol.md) 的「历史回放」。重建时注意：

- 输入的 assistant 消息会读到 `role`、`content`、`api`、`provider`、`model`、`stopReason`、`usage`、`timestamp`。保存时把模型返回的消息原样存下，去掉 `diagnostics` 就行。
- 签名字段必须原样过 JSON：`thinkingSignature`、`textSignature`、`thoughtSignature`、`redacted`。
- 思考块只对同一个 `provider`、`api`、`model` 回放，和这一轮开不开思考无关。换了模型时，pi-ai 会自动丢掉别的模型的思考。关着思考时，历史里的思考块照样会发出去，DeepSeek 接受。
- `stopReason` 是 `error` 或 `aborted` 的 assistant 消息，pi-ai 在输入时整条丢弃。中途停止的轮次要重建成 `stopReason: 'stop'` 的纯文本消息。
- 工具结果是 `{ role: 'toolResult', toolCallId, toolName, content, isError, timestamp }`。`timestamp` 必填，`content` 是 `TextContent` 的数组而不是字符串。每个工具调用都要有一条结果，顺序和调用一致，紧跟在它的 assistant 消息后面。不要带 `details` 和 `usage`。
- 校验失败、超时、中止、退出码非零，`isError` 都要是 `true`，原因写在 `content[0].text`。
- 模型以 `length` 结束却带着工具调用时，参数可能是截断的。不要执行，给每个调用返回一条错误结果。

## 图片

`ImageContent` 是 `{ type: 'image', data: base64, mimeType }`，放在 `UserMessage.content` 里。不支持图片的模型会自动换成占位文本。

适配器不会缩放图片，所以沿用前端的缩放，长边上限从 4096 降到 2000（DeepSeek 目录里的上限）。先不要把图片放进工具结果，否则会以 base64 存进会话文件。
