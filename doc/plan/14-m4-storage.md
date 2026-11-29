# M4 聊天记录存到后端

目标：会话和附件存在服务器上，换设备登录后能看到同样的历史。

存储用 Node 内置的 `node:sqlite`，不引入 npm 依赖。会话正文还是整份 JSON，放在一行里，消息树不拆成行。这样定的理由见 [00-background.md](00-background.md) 的「存储」一行。

## 数据目录

```
data/users/<用户id>/
  chat.db               会话和导入的暂存区（SQLite，WAL 模式）
  files/<文件id>/       附件：data 是原始字节，meta.json 是文件名和 MIME
  workspaces/<会话id>/  沙箱工作区
```

`chat.db` 里有三张表：

- `sessions(id, rev, title, created_at, updated_at, data)`：一行是一份会话，`data` 是整份会话的 JSON。`updated_at` 上有索引，列表按它降序。
- `session_files(session_id, file_id)`：会话引用了哪些附件。从一个会话所有提问的 `files[].id` 里收集，各个分支都算。
- `import_sessions(id, data)`：导入历史的暂存区。

附件的字节不进库，还在 `files/` 下：沙箱要把附件硬链接进 uploads/，下载时按流读。记忆的 `memory.json` 也不变，见 [16-m5-memory.md](16-m5-memory.md)。

后端代码：

- `server/src/storage/sessions.ts`：打开 `chat.db`、建表、三张表的读写，都放在这一个文件里。每次写入是一个事务。`synchronous` 设为 FULL，和 dsh 一样。
- `server/src/storage/files.ts`：补上 `remove`。
- `server/src/chat/turns.ts`：进行中的轮次按会话登记。
- `server/src/http/sessions.ts`：下面的路由，`app.ts` 挂上它。

后端只解读会话的 `id`、`title`、`createdAt`、`updatedAt`，以及提问里的 `files[].id`。其余原样保存，和 `replay` 一样。

## 规则

- **版本号**：没存过的会话是 0，每次 `PUT` 成功后加一。`rev` 对不上返回 412，不覆盖。
- **改标题**：列表和 `data` 里的 `title` 一起改，不动版本号。
- **删除会话**：先中止它正在进行的生成，等这一轮收尾，再删行。只被这个会话引用的附件跟着删。最后删沙箱容器和工作区，删不掉只记日志，不影响响应。之后的 10 分钟内，这个 id 的 `PUT` 返回 410，免得别的标签页把它存回来。
- **一轮生成**：同一个会话同一时间只允许一轮，否则 `POST /api/chat` 返回 409。
- **导入**：暂存的会话写在 `import_sessions`，暂存的附件放在 `imports/<导入id>/files/` 下，格式和 `files/` 相同。后端启动时清掉没完成的导入。
- **打不开库**：`chat.db` 打不开时后端启动失败并说明原因，不自动清空。

导入提交的顺序。任何一步崩掉都能恢复：

1. 把暂存的附件逐个写进 `files/`，和普通上传走同一个入口。崩在这里只多出没人引用的附件。
2. 一个事务：删掉全部会话和引用，把暂存的会话写成正式的，版本号记为 1，清空暂存。事务失败时原有数据不变。
3. 删掉提交前有人引用、提交后没人引用的附件。
4. 删掉 `imports/<导入id>/`。

## 路由

- `GET /api/sessions` 返回 `{ sessions }`，每项有 `id`、`title`、`createdAt`、`updatedAt`。
- `GET /api/sessions/:id` 返回 `{ rev, session }`，不存在时返回 404。
- `PUT /api/sessions/:id` 的请求体是 `{ rev, session }`，成功时返回 `{ rev }`，是新的版本号。`session.id` 和路径不一致，或者 `id`、`title`、`createdAt`、`updatedAt`、`messages` 里有一个不对，返回 400。
- `PATCH /api/sessions/:id` 的请求体是 `{ title }`，不存在时返回 404。
- `DELETE /api/sessions/:id` 返回 204，会话已经不存在时也一样。
- 导入是一组接口，见下表。

| 方法与路径                           | 用途                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `POST /api/imports`                  | 开始一次导入，返回 `{ id }`。上一次没完成的导入被丢弃                      |
| `POST /api/imports/:id/sessions`     | 请求体是会话数组，写进暂存区。同一批里 id 重复返回 409                     |
| `PUT /api/imports/:id/files/:fileId` | 暂存的附件，请求头和 `PUT /api/files/:id` 相同                             |
| `PATCH /api/imports/:id/sessions`    | 请求体是 `{ types, sessionIds }`，照 `types` 改这些会话里附件的 `mimeType` |
| `POST /api/imports/:id/commit`       | 按上面的顺序提交，返回 `{ sessions }`                                      |

`id` 不是当前这次导入时，后四个接口都返回 404。

## 前端

`src/services/chat/db.ts` 换成远程实现，函数签名保持不变：

| 现有函数                                    | 远程实现                                                     |
| ------------------------------------------- | ------------------------------------------------------------ |
| `loadSessionSummaries()`                    | `GET /api/sessions`                                          |
| `loadSession(id)`                           | `GET /api/sessions/:id`，404 当作不存在                      |
| `saveSession(session, files)`               | 先 `PUT /api/files/:id` 传新附件，再 `PUT /api/sessions/:id` |
| `renameSession(id, title)`                  | `PATCH /api/sessions/:id`                                    |
| `deleteSession(id)`                         | `DELETE /api/sessions/:id`                                   |
| `loadFile(id)`                              | `GET /api/files/:id`，404 当作不存在                         |
| `clearStaging()`                            | `POST /api/imports`，返回导入 id。会丢弃上一次没完成的导入   |
| `addStagingSessions(sessions)`              | `POST /api/imports/:id/sessions`                             |
| `saveStagingFiles(files)`                   | `PUT /api/imports/:id/files/:fileId`                         |
| `updateStagingFileTypes(types, sessionIds)` | `PATCH /api/imports/:id/sessions`                            |
| `commitStaging()`                           | `POST /api/imports/:id/commit`，返回新的摘要列表             |

- `saveFiles` 已经没有调用方，删掉。
- 暂存附件的文件名从已暂存的会话里查，放在 `X-File-Name` 里，MIME 用 Blob 自带的类型。
- 导入照旧一批一批地写暂存区，最后提交，`history/importArchive.ts` 基本不用改。开始之前先等所有在途的保存请求结束，免得旧的保存盖住刚导入的会话。

`store.ts` 的 `persist`：

- 版本号跟着会话走：`loadSession` 读到多少记多少，`saveSession` 成功后换成新的，没读过也没存过的会话从 0 开始。
- 同一个会话同时只发一个保存请求。进行中时又来了保存，就记下，等它结束后用最新的内容再存一次。
- 收到 412 时，如果这个会话正在生成，就等生成结束后强制保存：先读一次服务器上的版本号，会话已经不在就是 0，再用它保存。没在生成就重新加载这份会话。
- 收到 410 说明这个会话已经在别处删掉了：从列表和缓存里去掉，正在生成就中止。
- 流式生成期间每 5 秒保存一次。页面隐藏或关闭时也发一次，用 `keepalive`。这种请求的请求体不能超过 64 KB，超出的会话就不发，靠每 5 秒的那一次兜底。
- `POST /api/chat` 返回 409 时每 500 毫秒重试一次，最多 6 次，仍然不行再按出错显示。点停止之后马上重新生成，后端可能还在收尾。

首次运行这一版时，把浏览器 IndexedDB 里已有的会话一次性上传到后端：

- 在 `initChat` 成功之后做，不挡界面。每传完一份会话，摘要就并进列表。
- 服务器上已经有同 id 的会话时跳过。全部传完后在 localStorage 里记一个标记，之后不再读 IndexedDB。中途出错就不记，下次启动接着传。
- 照现在 `db.ts` 的 upgrade 回调打开 `chat-demo`，行为和升级前一致。IndexedDB 里的旧数据留着不删。

`initChat`、`ensureSessionLoaded`：请求失败时沿用现有的 `initError`、`sessionLoadErrors` 和重试按钮。`sessionSaveFailed` 的文案从「保存到本机」改成「保存到服务器」，历史导入、导出和删除全部对话的说明里提到「本地」的地方也照着改。

DeepSeek 历史 ZIP 的导入保留。旧的工具块类型（`server_tool_use`、`web_search_tool_result`、`web_fetch_tool_result`）只为导入的历史服务，`view.ts` 里渲染它们的代码照原样保留。新产生的回答用 `ToolPart`。

## 验证

`pnpm test` 覆盖：

- 版本号：对不上返回 412，别人的数据不被覆盖。改标题不动版本号。
- 附件引用：删会话时只删没人引用的附件，两个会话共用一份时都还在。
- 导入：提交后旧会话和旧附件被替换。写入中途失败时原有数据不变。后端重启后暂存区是空的。
- 同一会话的第二次 `POST /api/chat` 返回 409。删除会话会中止它正在进行的生成。
- 关掉再打开 `chat.db`，数据还在。

浏览器里：换一个浏览器配置文件登录，看到同样的会话和附件；重命名、删除；生成中途刷新页面，已输出的内容还在；导入一份 DeepSeek 导出的历史；升级前浏览器里已有的会话出现在列表里。
