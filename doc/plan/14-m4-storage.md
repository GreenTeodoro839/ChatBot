# M4 聊天记录存到后端

目标：会话和附件存在服务器上，换设备登录后能看到同样的历史。

存储用 Node 内置的 `node:sqlite`，不引入 npm 依赖。会话正文还是整份 JSON，放在一行里，消息树不拆成行。这样定的理由见 [00-background.md](00-background.md) 的「存储」一行。会话由后端掌管、前端只传操作，做法见 [19-backend-sessions.md](19-backend-sessions.md)。

## 数据目录

```
data/users/<用户id>/
  chat.db               会话和导入的暂存区（SQLite，WAL 模式）
  files/<文件id>/       附件：data 是原始字节，meta.json 是文件名和 MIME
  workspaces/<会话id>/  沙箱工作区
```

`chat.db` 里有三张表：

- `sessions(id, title, created_at, updated_at, data)`：一行是一份会话，`data` 是整份会话的 JSON。`updated_at` 上有索引，列表按它降序。
- `session_files(session_id, file_id)`：会话引用了哪些附件。每次写入会话时在同一个事务里重算，从一个会话所有提问的 `files[].id` 里收集，各个分支都算。
- `import_sessions(id, data)`：导入历史的暂存区。

附件的字节不进库，还在 `files/` 下：沙箱要把附件硬链接进 uploads/，下载时按流读。记忆的 `memory.json` 也不变，见 [16-m5-memory.md](16-m5-memory.md)。

后端代码：

- `server/src/storage/sessions.ts`：打开 `chat.db`、建表、三张表的读写，都放在这一个文件里。每次写入是一个事务。`synchronous` 设为 FULL，和 dsh 一样。
- `server/src/storage/files.ts`：附件的存和删。
- `server/src/http/sessions.ts`：下面的路由，`app.ts` 挂上它。

存储这一层只看会话的 `id`、`title`、`createdAt`、`updatedAt` 和提问里的 `files[].id`，用来填摘要和附件引用。其余字段原样保存。

## 规则

- **写入者只有后端**：前端不发整份会话，所以没有版本号，也不存在旧数据覆盖新数据。
- **读取**：`GET /api/sessions/:id` 直接返回会话。读到没收尾的回复、而这个会话没有进行中的一轮时，先标成 `stopped` 再返回，见 [19-backend-sessions.md](19-backend-sessions.md)。
- **改标题**：列表和 `data` 里的 `title` 一起改。
- **删除会话**：先中止它正在进行的生成，等这一轮收尾，再删行。只被这个会话引用的附件跟着删。最后删沙箱容器和工作区，删不掉只记日志，不影响响应。
- **导入**：暂存的会话写在 `import_sessions`，暂存的附件放在 `imports/<导入id>/files/` 下，格式和 `files/` 相同。后端启动时清掉没完成的导入。
- **打不开库**：`chat.db` 打不开时后端启动失败并说明原因，不自动清空。

导入提交的顺序。任何一步崩掉都能恢复：

1. 把暂存的附件逐个写进 `files/`，和普通上传走同一个入口。崩在这里只多出没人引用的附件。
2. 一个事务，清空暂存。`replace` 为 true 时删掉全部会话和引用，把暂存的会话写成正式的。为 false 时只补后端没有的会话，原有的会话不动。事务失败时原有数据不变。
3. `replace` 为 true 时，删掉提交前有人引用、提交后没人引用的附件。为 false 时什么都不删。
4. 删掉 `imports/<导入id>/`。

## 路由

- `GET /api/sessions` 返回 `{ sessions }`，每项有 `id`、`title`、`createdAt`、`updatedAt`。
- `GET /api/sessions/:id` 返回会话，不存在时返回 404。
- `POST /api/sessions/:id/select` 的请求体是 `{ messageId }`，返回改完的会话。消息不在当前路径上返回 400。
- `PATCH /api/sessions/:id` 的请求体是 `{ title }`，不存在时返回 404。
- `DELETE /api/sessions/:id` 返回 204，会话已经不存在时也一样。
- 导入是一组接口，见下表。

| 方法与路径                           | 用途                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| `POST /api/imports`                  | 开始一次导入，返回 `{ id }`。上一次没完成的导入被丢弃                             |
| `POST /api/imports/:id/sessions`     | 请求体是会话数组，写进暂存区。同一批里 id 重复返回 409，会话结构不合法返回 400    |
| `PUT /api/imports/:id/files/:fileId` | 暂存的附件，请求头和 `PUT /api/files/:id` 相同                                    |
| `PATCH /api/imports/:id/sessions`    | 请求体是 `{ types, sessionIds }`，照 `types` 改这些会话里附件的 `mimeType`        |
| `POST /api/imports/:id/commit`       | 按上面的顺序提交，返回 `{ sessions }`。请求体 `{ replace: false }` 表示只补不替换 |

`id` 不是当前这次导入时，后四个接口都返回 404。

会话 id 要能当目录名：字母或数字开头，之后是字母、数字、`_` `.` `-`，最长 128。暂存的会话也一样，不合法的返回 400。

## 前端

`src/services/chat/db.ts` 换成远程实现，只剩读取、操作和导入：

| 函数                                        | 实现                                             |
| ------------------------------------------- | ------------------------------------------------ |
| `loadSessionSummaries()`                    | `GET /api/sessions`                              |
| `loadSession(id)`                           | `GET /api/sessions/:id`，404 当作不存在          |
| `loadFile(id)`                              | `GET /api/files/:id`，404 当作不存在             |
| `clearStaging()`                            | `POST /api/imports`，返回导入 id                 |
| `addStagingSessions(sessions)`              | `POST /api/imports/:id/sessions`                 |
| `saveStagingFiles(files)`                   | `PUT /api/imports/:id/files/:fileId`             |
| `updateStagingFileTypes(types, sessionIds)` | `PATCH /api/imports/:id/sessions`                |
| `commitStaging()`                           | `POST /api/imports/:id/commit`，返回新的摘要列表 |

- 用户操作走 `store.ts`，见 [19-backend-sessions.md](19-backend-sessions.md)。
- 暂存附件的文件名从已暂存的会话里查，放在 `X-File-Name` 里，MIME 用 Blob 自带的类型。
- 导入照旧一批一批地写暂存区，最后提交，`history/importArchive.ts` 基本不用改，只是先写会话再读它的图片，附件上传时才查得到文件名。
- 导出时逐个读后端上的会话，未打开的也一样。

首次运行这一版时，把浏览器 IndexedDB 里已有的会话一次性上传到后端：

- 在 `initChat` 成功之后做，不挡界面。每传完一份会话，摘要就并进列表。
- 服务器上已经有同 id 的会话时跳过，服务器拒收的也跳过，在控制台记一条。网络错误和 5xx 中止上传。全部尝试完后在 localStorage 里记一个标记，之后不再读 IndexedDB。中止过就不记，下次启动接着传。
- 照原来 `db.ts` 的 upgrade 回调打开 `chat-demo`。IndexedDB 里的旧数据留着不删。

`initChat`、`ensureSessionLoaded`：请求失败时沿用现有的 `initError`、`sessionLoadErrors` 和重试按钮。文案里说到「本机」「本地」存储的地方，历史导入、导出和删除全部对话的说明，改成服务器。

DeepSeek 历史 ZIP 的导入保留。旧的工具块类型（`server_tool_use`、`web_search_tool_result`、`web_fetch_tool_result`）只为导入的历史服务，`view.ts` 里渲染它们的代码照原样保留。新产生的回答用 `ToolPart`。

## 验证

`pnpm test` 覆盖：

- 附件引用：删会话时只删没人引用的附件，两个会话共用一份时都还在。
- 导入：提交后旧会话和旧附件被替换。`replace` 为 false 时只补后端没有的，原有的不动。写入中途失败时原有数据不变。后端重启后暂存区是空的。
- 关掉再打开 `chat.db`，数据还在。

浏览器里：换一个浏览器配置文件登录，看到同样的会话和附件；重命名、删除；导入一份 DeepSeek 导出的历史；升级前浏览器里已有的会话出现在列表里。刷新、断开和重新接上的情形见 [19-backend-sessions.md](19-backend-sessions.md)。

## 实现后记

2026-11-29 完成。两点和最初的想法不同：

- **存储从 JSON 文件换成了 SQLite**。开工前用户问起，按调研的结论改的：chat-demo 的 `db.ts` 是照 IndexedDB 的事务和索引写的，SQLite 在服务器上是同类的东西，附件引用和导入提交各是一条事务。
- **一开始做了版本号和整份保存**，做完后按 [19-backend-sessions.md](19-backend-sessions.md) 重做，两者都去掉了。表结构里有过 `rev` 列，没有部署过，直接改掉了，没有做迁移。

实现时定下来的：

- 后端启动时清空暂存表，删掉 `imports/`。提交导入时先把暂存的附件写进 `files/`，再在一个事务里换会话，失败时原有数据不变。
- 会话 id 要符合 `SESSION_ID_PATTERN`，暂存的会话也一样，不然导入后打不开、删不掉。
- 暂存附件的文件名从已暂存的会话里查，所以导入时先写会话，再读它的图片。
- `chat.db` 的写入都是同步的短事务，后端同时还在流式输出。

实测：导出再导入，图片原件的哈希一致；`deepseek_data-2026-11-28.zip` 导入 5 个会话，都能打开；浏览器里旧的 IndexedDB 数据上传后图片在 `files/` 下，标记写上后不再重传；服务器上已有的同名会话不被覆盖。
