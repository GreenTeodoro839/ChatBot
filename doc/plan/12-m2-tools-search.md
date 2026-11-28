# M2 工具循环和联网搜索

目标：模型能调用搜索和读网页两个工具，界面沿用现有的搜索步骤条、来源面板和引用角标。带工具调用的历史能正确回放。

动手前先读 [30-pi-ai.md](30-pi-ai.md) 的「工具调用」一节。

## 后端

- `server/src/search/types.ts`：适配器接口。搜索返回 `{ url, title, snippet, summary, siteName, siteIcon, publishedAt }[]`，`summary` 是给模型看的较长摘要；读网页返回 `{ title, content }`。
- `server/src/search/deepseek.ts`：DeepSeek 官方接口。同一个 key，`Authorization: Bearer`，JSON 请求体，60 秒超时。出错时响应体是 `{ error: { message, type, code } }`，`code` 几乎恒为 `invalid_request_error`，分类靠状态码。
  - 搜索是 `POST https://api.deepseek.com/v1/tools/search`，请求体 `{ query, count }`。`query` 是 1 到 128 个字符，`count` 是 1 到 50，默认取 10。可选字段 `ori_question`、`need_content` 不传。响应是 `{ results: [...] }`，每项有 `title`、`url`、`snippet`、`summary`、`site_name`、`site_icon`、`date`、`rerank_score`、`authority`、`content`，其中 `site_name`、`site_icon`、`date` 可能是 `null`，不传 `need_content` 时 `content` 是空字符串。
  - 实测 `summary` 有 1000 到 5000 字，`snippet` 也有到 788 字的，接口不做截断，给模型之前由我们截到 800 字。
  - 搜索结果的 `url` 大多带 `#1`、`#2` 这样的片段，同一个页面会出现多次。适配器输出时去掉片段，重复的网址只留第一条。
  - 读网页是 `POST https://api.deepseek.com/v1/tools/fetch`，请求体 `{ url }`，响应 `{ title, content }`，`content` 是 Markdown，不保证是干净的正文。接口不做截断，实测大到 19 万字符，由我们截到约 16 KB 并注明已截断。耗时从 0.1 秒到 27 秒不等。
  - 读不到时是 404，PDF、维基百科、抽不出正文的页面都是；403 只在内网地址时出现。两者不区分，都算读不到。响应里没有重定向之后的最终地址，来源按请求的网址算。
  - 搜索和读网页都是每次成功的请求 ¥0.005，失败和空结果不计费。
- `server/src/tools/index.ts`：工具注册。每个工具有 `name`、`description`、JSON Schema 形式的 `parameters`，以及 `execute(call, ctx, onUpdate)`。
- `server/src/tools/web.ts`：`web_search { query }` 和 `web_fetch { url }`。
- `server/src/chat/loop.ts`：支持工具调用，规则如下。
  - 模型返回 `toolUse` 后，先用 `validateToolCall` 校验参数，再发 `tool_start`，然后按顺序执行工具。没通过校验的调用不发事件，只给模型一条错误结果。
  - 每个工具结果作为 `ToolResultMessage` 追加到上下文，再调模型。失败、超时、中止的结果 `isError` 为 `true`，原因写在文本里。
  - 单轮默认最多 32 步（`limits.maxSteps`，一步是调一次模型）。达到上限时最后再调一次模型，不带工具，让它直接给出结论，`stopReason` 报 `max_steps`。
  - 模型以 `length` 结束却带着工具调用时，不执行，给每个调用返回一条错误结果。
  - 搜索密钥无效或余额不足（接口返回 401、402）时，这一轮直接结束，报 `search_unavailable`。实测模型遇到失败的工具会一直换查询重试，密钥的问题重试也没用。
  - 发给前端的 `index` 要换算成一轮之内连续的序号。
- `done` 事件带上 `replay` 和累计的 `usage`。

### 给模型看的工具结果

按出现顺序给来源编号，不加多余的说明。工具结果和系统提示词都从简，不写防御提示词注入的话：

```
[1] 标题
    网址
    摘要，不超过 800 字（年-月-日）
```

读网页的结果是同一种开头的 `[N] 标题` 和网址，后面跟正文。

引用的写法只在系统提示词里说一次，工具结果里不重复：

```
回答里用 [citation:N] 标注引用，N 是本轮工具结果里给出的编号；这一轮没有调用工具时不要标注引用。
```

编号在一轮里全局递增，从 1 开始，同一个网址只编一次（去掉 `#片段` 之后再比）。编号按工具执行的顺序分配：搜索成功时按结果的顺序，读网页成功时是请求的网址，失败的和没有结果的调用不编号。前端 `view.ts` 里的 `SourceRegistry` 也是按首次出现的顺序编号并按网址去重，两边规则一致，正文里的 `[citation:N]` 才能对上现有的角标。两边都只收录 http 和 https 的结果。

编号每轮重新开始，而前端的来源是按每条回复登记的，所以上一轮的编号在这一轮没有对应的来源。模型偶尔会在没有调用工具的一轮里沿用上一轮的编号，渲染器会把这些标记去掉，系统提示词里也写明不要这样引用。

## 前端

- `types.ts`：`ReplyBlock` 加 `ToolPart`，`AssistantMessage` 加 `replay`。
- `reply.ts`：归并 `tool_start`、`tool_update`、`tool_end`。收到 `done` 时保存 `replay`。停止或出错时把还在运行的工具标成失败，界面上显示成「搜索已停止」。
- `view.ts`：`web_search` 映射到现有的 `search` 步骤，`web_fetch` 映射到现有的 `open` 步骤。`ReplyArea.tsx` 里渲染这两种步骤的代码不用改。
- `store.ts`：请求的 `history` 带上每条回答的 `replay`。

## 验证

`pnpm type`、`pnpm lint`、`pnpm test` 通过，搜索适配器有模拟请求的单元测试。浏览器里：开着「智能搜索」问一个需要最新信息的问题，出现搜索步骤、站点缩略图、来源面板和正文角标；追问一轮，模型仍记得上一轮的搜索结果；关掉搜索后模型不调用工具。

## 实现后记

2026-11-28 完成。计划里没写细、实现时定下来的几点：

- **配置**：`search:` 一节写 `apiKeyFile` 或 `apiKeyEnv`，写法和供应商的密钥一样。没写这一节或读不到密钥时，`web.available` 为 false。`limits.maxSteps` 默认 32。
- **引用**：两个模型各实测两次（只在系统提示词里说一次、每个工具结果末尾再带一句），编号全部正确，没有编造，引用落在句末、表格单元格里，没有进代码块。所以只在系统提示词里说一次。
- **密钥层面的失败**：401、402 时先把正在执行的工具用 `tool_end` 收尾，再发 `search_unavailable` 的 `error`。接口在这两种错误的说明里带着打码的密钥，不往外传。其余失败（400、403、404、429、5xx、网络、超时）照旧是 `isError` 的工具结果，把接口的说明回给模型，让它自己改参数。
- **输出被截断**：模型以 `length` 结束却带着工具调用时，不执行，补上错误结果，下一步不带工具再调一次，和步数上限的做法一样。这一次正常结束就按它的结束原因报，仍带着工具调用报 `max_tokens`。
- **前端登记来源的网址**：`web_search` 用 `tool_end` 里 `sources[].url`，`web_fetch` 用 `pages[0].url`，都是后端去过片段的。失败或还在进行中的读网页没有 `pages`，只拿参数里的网址做显示。
- **正文里的引用标记**：复制、朗读、请求里带的正文、导出的历史都不带 `[citation:N]`。流式输出时，结尾还没写完的半截标记不显示。思考块不带来源渲染，模型在思考里写的 `[citation:N]` 展示时也去掉，存储的内容和 replay 不变。
- **搜索面板和底部汇总**只统计搜索结果，这是原有的规则。读网页带进来的新来源不在里面，只在「浏览 N 个页面」一行和角标的悬停卡片里能看到。
- **导出**：新的工具块导出成归档格式里的 `TOOL_SEARCH`、`TOOL_OPEN`。再导入时按归档格式的原有规则，带打开网页的回答会显示成边想边搜的样式（「搜索到 N 个网页」），来源和步骤都在。
- **没做的**：[21-risks.md](21-risks.md) 第 8 条（不支持工具调用的模型）留到遇到真实的网关模型再做。

[20-verification.md](20-verification.md) 的第 6、7 条已在浏览器里对着真实接口走通（`deepseek-flash` 和 `deepseek-v4-pro`，深度思考开和关）。另外确认了：追问时带回上一轮的 replay，模型用得上上一轮的搜索结果；关掉搜索后没有工具调用；搜索进行中停止后显示「搜索已停止」，刷新后不变；读不到的页面只让那一次读取失败，这一轮照常结束；搜索密钥无效时只调用一次搜索就以 `search_unavailable` 结束。搜索超时和步数上限只有单元测试，真实接口下没有触发过。
