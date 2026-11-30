# 搜索和读网页的后端

M2 之后加的（2026-11-29）。模型的两个工具、结果格式、来源编号都不变，只是搜索和读网页各自可以换后端。在后端配置里选，没有界面开关。做法照搬 dsh（DeepSeek Harness）的 `packages/web/`，和它不同的地方在下面单独列出。

## 配置

```yaml
search:
  # deepseek 或 anthropic，不写时 deepseek
  provider: deepseek
  # 所选后端的密钥，apiKey、apiKeyFile、apiKeyEnv 三选一。没有密钥就不提供联网。
  apiKeyFile: /tmp/api.key
  anthropic:
    # 代码在后面拼 /messages
    baseUrl: https://api.deepseek.com/anthropic/v1
    model: deepseek-v4-flash
    # 一次搜索最多让模型搜几次，不写时 1
    maxUses: 1

fetch:
  # deepseek 或 local，不写时 deepseek
  provider: deepseek
  # provider 为 deepseek 时的密钥，不写时沿用搜索的密钥
  apiKeyFile: /tmp/api.key
```

读网页沿用搜索密钥的条件：搜索后端是 `deepseek`，或者搜索后端是 `anthropic` 而端点在 `deepseek.com` 上。其余情况（比如搜索用官方 Anthropic 的密钥）要给 `fetch` 单独写密钥，没写时启动就报错。

## 四种后端

| 后端              | 做法                                                                             | 特点                                                                                                                                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 搜索 `deepseek`   | `POST /v1/tools/search`                                                          | 每次成功的请求 ¥0.005。结果带摘要、站点名和站点图标。                                                                                                                                                                                                                                               |
| 搜索 `anthropic`  | 单独发一次 Anthropic 兼容的 Messages 请求，声明 `web_search_20250305` 服务端工具 | 默认指向 DeepSeek 的兼容端点，用 DeepSeek 的密钥，只按 token 计费，结果同样带摘要和站点图标。每次搜索要过一遍模型，实测 4 到 5 秒，DeepSeek 接口是 0.3 秒。指向官方 Anthropic（`baseUrl: https://api.anthropic.com/v1`）时每千次搜索 10 美元，另加 token 费用，结果没有摘要，用正文引用的摘录代替。 |
| 读网页 `deepseek` | `POST /v1/tools/fetch`                                                           | 每次 ¥0.005。返回的是提取过的正文，比较干净，但维基百科、GNU 文档这类站点读不到，慢的时候要十几秒。                                                                                                                                                                                                 |
| 读网页 `local`    | 后端自己 GET 网页，HTML 用 turndown 转成 Markdown                                | 免费，能读内网和本机。不支持 PDF、图片和需要 JavaScript 才有内容的页面，不伪装成浏览器，所以有些站点读不到。                                                                                                                                                                                        |

## 搜索 anthropic

照 dsh 的 `web-search-deepseek`，实现在 `server/src/search/anthropic.ts`。

- 请求体是 `{ model, max_tokens: 4096, messages, tools, thinking }`。`messages` 只有一条用户文本 `Perform a web search for the query: <query>`，`tools` 是 `[{ type: 'web_search_20250305', name: 'web_search', max_uses }]`，`thinking` 是 `{ type: 'disabled' }`。不发 `tool_choice`，不发系统提示词。请求头同时带 `x-api-key` 和 `Authorization: Bearer`。
- 用 node 自带的 fetch 直接发，不经过 pi-ai。pi-ai 解析不了服务端工具的结果块，这次辅助请求也不该进入主对话的回放。
- 只认 `web_search_tool_result` 块里的 `web_search_result`。模型写的正文不用，它会改写和编造网址。一个结果块都没有按失败处理，不回退到别的后端。
- `maxUses` 默认是 1，dsh 是 5。我们最多取 10 条结果，多搜的会被丢掉，用官方 Anthropic 时是白花钱。
- 网址去掉 `#片段` 后去重，只留 http 和 https。实测 30 条结果里 12 条带片段。
- 官方 Anthropic 的结果没有 `snippet`，按网址从正文块的 `citations[].cited_text` 里补，每段不超过 150 个字符。DeepSeek 的兼容端点直接给 `snippet`、`site_name`、`site_icon`，`page_age` 实测全是 `null`。
- `stop_reason` 是 `pause_turn` 时，把这次的 assistant 内容原样追加进去再请求一次，最多续两次。这一条只有假服务的测试。

## 读网页 local

传输照 dsh 的 `web-fetch-http`，HTML 转 Markdown 照 dsh 的 `tool-web`，实现在 `server/src/search/local.ts`。

- 匿名 GET，请求头里写明自己是 ChatBot，不伪装成浏览器（dsh 也这样），不带 cookie。所以知乎、百度贴吧、Stack Overflow、npm 这类只放行浏览器的站点是 403，读不到；抖音、头条、36 氪、必应的首页靠 JavaScript 出内容，读出来是空的或只有几个字。只允许 http 和 https，网址不能带用户名密码，不超过 2048 个字符。目标地址不限制，内网和本机也能读。
- 超时 30 秒，原始响应最多 5,000,000 字节。有 `Content-Length` 且超限直接报错，没有或少报就读到上限停。
- `text/html` 和 `application/xhtml+xml` 按 HTML 处理；其余的 `text/*`、JSON、XML 原样返回；别的内容类型（PDF、图片、二进制）报不支持。
- 字符编码先看响应头的 charset，没有就嗅探 HTML 开头的 `<meta charset>`，再没有用 UTF-8。
- HTML 先整段去掉 script 和 style，再截到 1,000,000 个字符，然后用 turndown 加 GFM 插件转换：围栏代码块、`-` 列表、表格、删除线。转换规则照 dsh，去掉 script、style、noscript、template、iframe 这类不可见元素。
- 非 2xx 报错并带上状态码。目标网页返回 401、402 不当成密钥问题。
- 转换前照 dsh 的 `exceedsConversionDepth` 数嵌套层数，超过 512 层就不转换，正文只有一句 `[网页 HTML 嵌套过深，已跳过转换]`。这段照搬，没有改。它宁可多算，所以有两种正常页面会被误判：省略结束标签的列表项很多（`<li>` 不写 `</li>`），或者注释写成 `<!--a …></a-->`（注释里的标签被当成还开着）。这时读到的就是那一句占位文案，模型会说自己没读到内容。实测 51 个页面里有 2 个：游民星空首页、W3C 的 HTML 5.2 规范。

### 和 dsh 不同的地方

- 跟随跨源重定向，最多 5 跳。dsh 只跟同源，http 到 https、短链接这类跳转会直接失败。
- 嗅探 `<meta charset>`。dsh 只看响应头，很多中文站点把编码写在页面里。
- 先整段去掉脚本再截断源码。dsh 是先截后转，实测会把截断点所在的脚本内容转成一大段 JS 文本。
- 去掉页面框架元素：nav、form 一律去掉，header、footer、aside 在 article 之外时去掉，文章自己的标题块保留。dsh 整页都转。
- 不照搬 dsh 在每条结果前加的「外部网页内容」提示，见 AGENTS.md。
- 给模型的网页正文上限是 32 KB，两种读网页后端都是。dsh 是 20 万字符，对聊天上下文来说太大。

## 依赖

`turndown` 和 `@joplin/turndown-plugin-gfm`，只在选了 `local` 时加载。安装后约 9 MB，几乎全是 turndown 自带的 DOM 实现 `@mixmark-io/domino`。

## 验证

2026-11-29 的实测：

- `anthropic` 搜索指向 DeepSeek 的兼容端点：调研时 5 次、冒烟 2 次全部成功，每次 10 条结果，带 `snippet`、`site_name`、`site_icon`，耗时 0.1 到 4 秒。
- `local` 读网页：维基百科一篇 546 KB 的页面转成约 18.8 万字符，0.4 秒；GNU Bash 手册 1 MB 转成约 66 万字符，1 秒；MDN 一篇 208 KB 的页面转成约 2900 个字符，0.3 秒；arXiv 的 PDF 报不支持的内容类型。
- 编码：4399.com 的响应头不带 charset，页面里写的是 `gb2312`，读出来的中文正常。
- 抽查 51 个真实页面：38 个读出正文；5 个 403（知乎、百度贴吧、Stack Overflow、npm、游侠网）；5 个靠 JavaScript 出内容，读出来是空的；1 个返回验证页；2 个被嵌套检查误判（见上）。
- `anthropic` 搜索加 `local` 读网页、`deepseek` 搜索加 `deepseek` 读网页，各跑了一轮完整的对话，来源编号和引用正常。
- 浏览器里对着真实页面走了一遍：`anthropic` 加 `local` 8 个用例，默认后端 2 个回归用例。搜索步骤、来源面板、引用角标、打开网页、PDF 和 403 的失败提示、关掉搜索后的回答都正常。

没有实测的：官方 Anthropic 的端点，没有密钥，`pause_turn` 和用 `citations` 补摘要都只有假服务的测试；超过 5 MB 的页面，只有假 fetch 的测试；`maxUses` 大于 1。

没有做的：正文提取。长页面只能读到开头的 32 KB，维基百科这类页面读不到后半部分，开头还有一大段信息框的标签，一篇 546 KB 的条目里前 32 KB 有 18 KB 是标签、5 KB 是链接地址。
