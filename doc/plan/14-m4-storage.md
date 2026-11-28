# M4 聊天记录存到后端

目标：会话和附件存在服务器上，换设备登录后能看到同样的历史。

## 后端

- `server/src/storage/sessions.ts`：每个会话一个 JSON 文件，路径是 `data/users/<用户id>/sessions/<会话id>.json`，版本号存在旁边。写入时先写临时文件再改名。启动时读全部会话，在内存里维护摘要索引和附件的引用计数。
- `server/src/storage/files.ts`：补上删除。附件不再被任何会话引用时才删。
- `server/src/storage/imports.ts`：导入用的暂存区，对应现在 IndexedDB 里的两个 staging 表。
- 同一个会话同一时间只允许一轮生成在进行，否则 `POST /api/chat` 返回 409。
- 路由：
  - `GET /api/sessions` 返回摘要列表，每项有 `id`、`title`、`createdAt`、`updatedAt`。
  - `GET /api/sessions/:id` 返回整份会话和它的版本号，不存在时返回 404。
  - `PUT /api/sessions/:id` 的请求体是 `{ rev, session }`。`rev` 和已存的版本号不一致时返回 412，不覆盖。成功时返回新的版本号。
  - `PATCH /api/sessions/:id` 改标题。
  - `DELETE /api/sessions/:id` 中止这个会话正在进行的生成，删会话、无引用的附件、沙箱容器和工作区。之后的 10 分钟内，这个 id 的 `PUT` 返回 410。
  - 导入是一组接口，见下表。

## 前端

`src/services/chat/db.ts` 换成远程实现，函数签名保持不变：

| 现有函数                                    | 远程实现                                                         |
| ------------------------------------------- | ---------------------------------------------------------------- |
| `loadSessionSummaries()`                    | `GET /api/sessions`                                              |
| `loadSession(id)`                           | `GET /api/sessions/:id`，404 当作不存在                          |
| `saveSession(session, files)`               | 先 `PUT /api/files/:id` 传新附件，再 `PUT /api/sessions/:id`     |
| `renameSession(id, title)`                  | `PATCH /api/sessions/:id`                                        |
| `deleteSession(id)`                         | `DELETE /api/sessions/:id`                                       |
| `saveFiles(files)`                          | `PUT /api/files/:id`，请求体是原始字节，文件名和类型放在请求头里 |
| `loadFile(id)`                              | `GET /api/files/:id`，在内存里缓存 Blob                          |
| `clearStaging()`                            | `POST /api/imports`，返回导入 id。会丢弃上一次没完成的导入       |
| `addStagingSessions(sessions)`              | `POST /api/imports/:id/sessions`                                 |
| `saveStagingFiles(files)`                   | `PUT /api/imports/:id/files/:fileId`                             |
| `updateStagingFileTypes(types, sessionIds)` | `PATCH /api/imports/:id/sessions`                                |
| `commitStaging()`                           | `POST /api/imports/:id/commit`，返回新的摘要列表                 |

- 导入照旧一批一批地写暂存区，最后提交。后端提交时先写好新的目录，再整体替换，失败时保留原有数据。这样 `history/importArchive.ts` 基本不用改。
- `store.ts` 的 `persist`：每个会话维护递增的 `rev`。同一个会话同时只发一个保存请求，后面的保存排在它后面。收到 412 时，如果这个会话正在生成就等生成结束后强制保存，否则重新加载这份会话。
- 流式生成期间每 5 秒保存一次。浏览器在页面关闭时发出的保存请求有 64 KB 的大小上限，大会话存不进去。
- 首次运行这一版时，把浏览器 IndexedDB 里已有的会话一次性上传到后端。上传完之前不删浏览器里的数据。
- `initChat`、`ensureSessionLoaded`：请求失败时沿用现有的 `initError`、`sessionLoadErrors` 和重试按钮。`sessionSaveFailed` 的文案从「保存到本机」改成「保存到服务器」。

DeepSeek 历史 ZIP 的导入保留。旧的工具块类型（`server_tool_use`、`web_search_tool_result`、`web_fetch_tool_result`）只为导入的历史服务，`view.ts` 里渲染它们的代码照原样保留。新产生的回答用 `ToolPart`。

## 验证

`pnpm test` 覆盖版本号冲突、引用计数、导入的提交和回滚。

浏览器里：换一个浏览器配置文件登录，看到同样的会话；重命名、删除；生成中途刷新页面，已输出的内容还在；导入一份 DeepSeek 导出的历史；升级前浏览器里已有的会话出现在列表里。
