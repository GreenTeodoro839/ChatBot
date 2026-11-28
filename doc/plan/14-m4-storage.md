# M4 聊天记录存到后端

目标：会话和附件存在服务器上，换设备登录后能看到同样的历史。

## 后端

- `server/src/storage/sessions.ts`：每个会话一个 JSON 文件，路径是 `data/users/<用户id>/sessions/<会话id>.json`，版本号存在旁边。写入时先写临时文件再改名。启动时读全部会话，在内存里维护摘要索引和附件的引用计数。
- `server/src/storage/files.ts`：补上删除。删除会话时，只删不再被任何会话引用的附件。
- 路由：
  - `GET /api/sessions` 返回摘要列表，每项有 `id`、`title`、`createdAt`、`updatedAt`。
  - `GET /api/sessions/:id` 返回整份会话，不存在时返回 404。
  - `PUT /api/sessions/:id` 的请求体是 `{ rev, session }`。`rev` 小于或等于已存的版本号时返回 409，不覆盖。
  - `PATCH /api/sessions/:id` 改标题。`DELETE /api/sessions/:id` 删会话、无引用的附件、沙箱容器和工作区。
  - `POST /api/history/replace` 用一批会话和附件原子替换全部历史。做法是先用 `PUT /api/files/:id` 传好新的附件，再提交会话列表和引用到的附件 id。后端先写进临时目录，成功后整体替换。

## 前端

`src/services/chat/db.ts` 换成远程实现，函数签名保持不变，`store.ts` 只改 `persist`。

| 现有函数 | 远程实现 |
| --- | --- |
| `loadSessionSummaries()` | `GET /api/sessions` |
| `loadSession(id)` | `GET /api/sessions/:id` |
| `saveSession(session, files)` | 先 `PUT /api/files/:id` 传新附件，再 `PUT /api/sessions/:id` |
| `renameSession(id, title)` | `PATCH /api/sessions/:id` |
| `deleteSession(id)` | `DELETE /api/sessions/:id` |
| `saveFiles(files)` | `PUT /api/files/:id` |
| `loadFile(id)` | `GET /api/files/:id`，在内存里缓存 Blob |
| `clearStaging`、`addStagingSessions`、`saveStagingFiles`、`updateStagingFileTypes`、`commitStaging` | 合并成 `replaceHistory(sessions, files)` 一个函数，调用 `POST /api/history/replace` |

- `store.ts` 的 `persist`：每个会话维护递增的 `rev`，随保存请求发出。收到 409 当作保存成功，因为那说明已经有更新的版本。
- `backup.ts`、`history/importArchive.ts`：导入时不再写暂存区，在内存里收集会话和图片，最后调用 `replaceHistory`。
- `initChat`、`ensureSessionLoaded`：请求失败时沿用现有的 `initError`、`sessionLoadErrors` 和重试按钮。

DeepSeek 历史 ZIP 的导入保留。旧的工具块类型（`server_tool_use`、`web_search_tool_result`、`web_fetch_tool_result`）只为导入的历史服务，`view.ts` 里渲染它们的代码照原样保留。新产生的回答用 `ToolPart`。

## 验证

`pnpm test` 覆盖版本号冲突、引用计数和原子替换。

浏览器里：换一个浏览器配置文件登录，看到同样的会话；重命名、删除；生成中途刷新页面，已输出的内容还在；导入一份 DeepSeek 导出的历史。
