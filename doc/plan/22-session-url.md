# 会话地址

目标：会话由后端掌管以后，地址要显式指向正打开的那份会话；浏览器返回、前进能切换打开过的对话。原来 chat-demo 的状态都在浏览器里，地址一直不动。

2026-11-29 定，M4 之后加的。没有参照：上游 chat-demo 没有路由；dsh 的 web 客户端也没有把会话放进地址（只有登录页用 `replaceState` 清 token）。

## 路由

| 地址           | 页面                           |
| -------------- | ------------------------------ |
| `/`            | 新对话（欢迎页），没有会话     |
| `/s/<会话 id>` | 这份会话                       |
| 其他           | 不是本应用的路径，后端返回 404 |

会话 id 和沙箱、存储用同一份规则，`shared/route.ts` 的 `SESSION_ID_PATTERN`：字母或数字开头，之后是字母、数字、`_` `.` `-`，最长 128。

## 地址什么时候变

- 打开 `/s/<id>`：会话列表读完以后，id 在列表里就打开它，不写历史。不在列表里（删了、不认识）或者 `/s/` 下不合法：显示欢迎页，地址换成 `/`，提示「对话不存在」。列表加载失败时保留原来的错误状态和重试按钮，重试成功以后地址才生效。
- 未登录：登录页就在原地址上；登录后打开地址里的会话。
- 侧边栏选会话：`pushState` 到 `/s/<id>`，再打开。
- 开新对话：`pushState` 到 `/`，再显示欢迎页；已经在 `/` 时什么也不压。
- 新会话的第一条提问创建会话时：`replaceState` 到 `/s/<id>`，返回不会落在一个空的新对话上。
- 删除当前会话、替换历史（导入、删除全部）后当前会话不在了：`replaceState` 到 `/`。
- 返回、前进：按地址显示，和页面加载一样，不写历史。
- 不认识、但也不在 `/s/` 下的路径：当 `/` 处理并换掉地址，不提示。

切换会话的入口都走 `src/services/chat/address.ts` 和 `store.ts` 里的 `newChat`、`selectSession`、`applyAddress`，地址和 `activeId` 只在这一处对齐。

## 实现

- `shared/route.ts`：纯逻辑。`parseSessionPath` 把路径分成新对话、会话、`/s/` 下不合法、别的路径；`sessionPath` 生成地址。测试在 `server/test/route.test.ts`。
- 前端 `src/services/chat/address.ts`：读写 `history` 的唯一地方。`src/app/App.tsx` 在会话列表就绪、登录完成时调 `applyAddress`，并监听 `popstate`。
- 后端：`GET /s/<合法 id>` 返回 `index.html`，`Cache-Control` 和 `/` 一样是 `no-cache`。其他路径照旧找静态文件，所以 `/s/<id>/x`、`/static/` 下缺失的文件还是 404。`isSessionPagePath`、`withRootBase` 在 `server/src/http/static.ts`。
- 构建产物的资源是相对地址（为了 `file://` 也能打开）。在 `/s/<id>` 返回首页时补一个 `<base href="/">`，资源仍从 `/static/` 加载；`/` 和 `file://` 下原样。
- 开发服务器：`rspack.config.ts` 的 `historyApiFallback` 只把合法的 `/s/<id>` 重写到 `index.html`，其他路径原样还回去，缺文件还是 404。规则是 `shared/route.ts` 的 `HISTORY_FALLBACK_REWRITES`，测试在 `server/test/dev-server.test.ts`。开发时的 `index.html` 还由 HTML 插件补 `<base href="/">`，资源仍从根目录加载；生产构建不加，保持相对地址。

## 实现时定下的

- 不恢复滚动位置，不改 `document.title`，侧边栏不做成真正的链接。
- 地址已经是要去的地方时不再 `pushState`，免得返回要连按两次。
- 删除、替换历史、操作没被后端受理时，地址跟着退回 `/`，不会留着一个已经不存在的 id。
- 新会话首条消息用 `replaceState`，所以「新对话」那条历史被会话本身取代，返回直接到上一个会话。
- 登录页和错误页都保持当前地址；列表加载失败后重试成功、登录成功这两个时机才把地址应用到界面上。

## 验证

- 单元测试覆盖地址解析的每种情况、生成地址、开发服务器的回退规则和 `<base>` 的补法。
- 服务端：`/s/<id>` 是页面，`/s/<id>/x`、`/s/-bad`、`/static/js/missing.js` 是 404，`/api/*` 不变。
- 浏览器（真实模型）：直接打开 `/s/<id>`、刷新、登录后打开；侧边栏切换；A → B → 新对话 → 首条消息建 C → 返回 → 前进；删除当前会话；`/s/does-not-exist` 提示并回到 `/`；在页面里走到不合法或未知路径时回到 `/`；登录页在 `/s/<id>`；流式回答中切走再返回，文字继续；375px 下选会话收起抽屉。
