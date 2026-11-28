# M2 工具循环和联网搜索

目标：模型能调用搜索和读网页两个工具，界面沿用现有的搜索步骤条、来源面板和引用角标。带工具调用的历史能正确回放。

## 后端

- `server/src/search/types.ts`：适配器接口。搜索返回 `{ url, title, snippet, siteName, siteIcon, publishedAt }[]`，读网页返回 `{ title, content }`。
- `server/src/search/deepseek.ts`：DeepSeek 官方接口。同一个 key，`Authorization: Bearer`，JSON 请求体，60 秒超时。出错时响应体是 `{ error: { message, type, code } }`。
  - 搜索是 `POST https://api.deepseek.com/v1/tools/search`，请求体 `{ query, count }`。`query` 是 1 到 128 个字符，`count` 是 1 到 50，默认取 10。可选字段 `ori_question`、`need_content` 不传，`need_content` 保持 `false`。响应是 `{ results: [...] }`，每项有 `title`、`url`、`snippet`、`summary`、`site_name`、`site_icon`、`date`、`rerank_score`、`authority`、`content`，其中 `site_name`、`site_icon`、`date` 可能是 `null`。只有返回非空结果才计费。
  - 读网页是 `POST https://api.deepseek.com/v1/tools/fetch`，请求体 `{ url }`，响应 `{ title, content }`，`content` 是 Markdown。403 表示被安全策略拦截，404 表示取不到正文。
- `server/src/tools/index.ts`：工具注册。每个工具有 `name`、`description`、JSON Schema 形式的 `parameters`，以及 `execute(call, ctx, onUpdate)`。
- `server/src/tools/web.ts`：`web_search { query }` 和 `web_fetch { url }`。
- `server/src/chat/loop.ts`：支持工具调用，规则如下。
  - 模型返回 `toolUse` 后，先用 `validateToolCall` 校验参数，再发 `tool_start`，然后按顺序执行工具。
  - 每个工具结果作为 `ToolResultMessage` 追加到上下文，再调模型。失败、超时、中止的结果 `isError` 为 `true`。
  - 单轮默认最多 32 步。达到上限时最后再调一次模型，不带工具，让它直接给出结论，`stopReason` 报 `max_steps`。
  - 模型以 `length` 结束却带着工具调用时，不执行，给每个调用返回一条错误结果。
  - 发给前端的 `index` 要换算成一轮之内连续的序号。
- `done` 事件带上 `replay` 和累计的 `usage`。

### 给模型看的工具结果

按出现顺序给来源编号，不加多余的说明。工具结果和系统提示词都从简，不写防御提示词注入的话：

```
[1] 标题
    网址
    摘要，不超过 800 字（日期）

请用 [citation:N] 标注引用，N 是上面的编号。
```

编号在一轮里全局递增，同一个网址只编一次。前端 `view.ts` 里的 `SourceRegistry` 也是按首次出现的顺序编号并按网址去重，两边规则一致，正文里的 `[citation:N]` 才能对上现有的角标。两边都只收录 http 和 https 的结果。

## 前端

- `types.ts`：`ReplyBlock` 加 `ToolPart`，`AssistantMessage` 加 `replay`。
- `reply.ts`：归并 `tool_start`、`tool_update`、`tool_end`。收到 `done` 时保存 `replay`。停止时把还在运行的工具标成已中止。
- `view.ts`：`web_search` 映射到现有的 `search` 步骤，`web_fetch` 映射到现有的 `open` 步骤。`ReplyArea.tsx` 里渲染这两种步骤的代码不用改。
- `store.ts`：请求的 `history` 带上每条回答的 `replay`。

## 验证

`pnpm type`、`pnpm lint`、`pnpm test` 通过，搜索适配器有模拟请求的单元测试。浏览器里：开着「智能搜索」问一个需要最新信息的问题，出现搜索步骤、站点缩略图、来源面板和正文角标；追问一轮，模型仍记得上一轮的搜索结果；关掉搜索后模型不调用工具。
