# 自动记忆与历史检索

在 [M5 手动记忆](16-m5-memory.md) 之上，补齐「自动画像蒸馏」和「历史对话按需检索」，让聊天站既能跨月记住用户的背景、项目和隐式偏好，又能在几百上千个历史会话里按需捞出具体细节，且上下文占用恒为 $O(1)$。

配套的蒸馏、重锚定、系统注入和工具描述提示词单独放在 [26-memory-prompts.md](26-memory-prompts.md)。

## 四层结构

| 层级 | 存放 | 写入者 | 作用 |
| --- | --- | --- | --- |
| 1. 手动设定（M5） | `memory/memory.json` | 仅用户 | 硬规则与置顶事实，最高优先级，AI 绝不修改 |
| 2. 动态画像 | `memory/state.json`（由 `events.jsonl` 物化） | 后台低频蒸馏 + 用户手动编辑 | 精简 Markdown（目标 ≤ 600 字）：长期稳定事实、近期在做（≤ 4 条）、沟通偏好 |
| 3. 月度摘要账本 | 同上 `digests` | 后台低频蒸馏 | 每月 ≤ 180 字的不可变摘要（含跨月弱信号），用于季度重锚定，也供模型一步盘点全年 |
| 4. 历史对话检索 | `chat.db` 内 FTS5 派生表 | 随会话增删改同步 | 不上向量库，用 SQLite FTS5（CJK Bigram + BM25）按需查具体参数与原话 |

## 开关、清除与防追溯

用户级记忆状态有一个总开关 `enabled`（默认开启），并支持独立清除。

- **关闭记忆（`enabled = false`）**：
  - 聊天请求不注入手动设定和动态画像，也不向模型暴露 `search_chats`、`read_chat`、`read_monthly_digests` 三个工具；系统提示词和工具列表与无记忆时逐字节一致。
  - 后台调度器直接跳过该用户，不执行蒸馏或重锚定。
- **重新打开（`false → true`）**：
  - 之前保留的手动设定、动态画像和月度账本恢复生效。
  - 打开瞬间把所有现有会话的水位（见下节）静默推进到当前最新位置，记一条 `toggle` 事件——**关闭期间聊的对话绝不会被追溯补蒸馏**。
- **清除记忆**：
  - 清除自动记忆（`clear_auto`）：清空动态画像和月度账本，同时把所有现有会话水位推进到当前最新位置，防止下一次定时任务把历史对话重新蒸馏回来；不动手动设定。
  - 清除全部记忆（`clear_all`）：在 `clear_auto` 基础上同时清空 M5 手动设定。

## 后端 Event Sourcing（类 Git 轻量版本管理）

可变自动记忆只由后端通过事件日志管理，不暴露历史版本给前端，也不让模型知道它的存在。目录仍在 `<用户目录>/memory/`：

- **`events.jsonl`（只追加，事实源）**：每次变更追加一行 JSON，带单调递增的 `rev` 和 `parentRev`。因为画像不到 2KB，直接存完整快照而非行级 diff，避免合并与补丁错误，也便于人工审计和按 `rev` 回滚。
- **`state.json`（物化当前视图，写临时文件再 `rename`）**：存 `rev`、`enabled`、`profile`、`digests`、`watermarks`、`lastDistilledAt`、`batchesSinceReanchor`。文件缺失或损坏时，重放 `events.jsonl` 即可完整重建。

事件结构示例：

```json
{
  "rev": 14,
  "parentRev": 13,
  "at": 1795939200000,
  "type": "distill",
  "model": "gpt-6.2-sol",
  "sources": [{ "sessionId": "s025", "fromTurn": 8, "toTurn": 12 }],
  "profile": "## 长期稳定事实与背景\n...",
  "digest": { "month": "2026-11", "text": "[2026-11] ..." }
}
```

事件类型固定为 6 种：`distill`、`reanchor`、`manual_edit`、`toggle`、`clear`、`revert`。

**并发防踩踏（乐观锁）**：后台蒸馏耗时数秒，启动前记录 `baseRev = state.rev`。模型返回准备落盘时，在串行写队列里校验当前 `state.rev === baseRev`；若期间用户手动改了画像、关了开关或点了清除，直接丢弃本次过期的后台结果，绝不覆盖用户操作。

## 增量水位与旧对话续聊

不按“会话是否已总结”记布尔值，而是按会话记录消费水位（存 `state.json` 的 `watermarks`）：

```ts
type SessionWatermark = {
  /** 上次消费到的最后一条消息 id；用于定位增量起点 */
  lastMessageId: string | null
  /** 兜底计数（仅计入有效纯文本消息） */
  consumedCount: number
  /** 上次消费时该会话的 updatedAt */
  updatedAt: number
}
```

当用户翻出半年前已蒸馏过的旧对话又续聊了几句：

1. 该会话的 `updatedAt` 刷新到今天，重新进入 24 小时冷却期；冷却结束后，调度器发现 `lastMessageId` 之后存在新消息，将其纳入待处理池。
2. **只抽增量切片**：只提取 `lastMessageId` 之后的新消息，绝不重读半年前的旧聊天；切片头部附一条极短锚点（`[续聊旧会话 · 标题：<title> · 新增于 YYYY-MM-DD]`），并顺带截取续聊前最后 1 条用户发言作为 1 句语境桥接，防止新消息缺少主语。
3. **时间归属按新聊日期**：该切片归入当前批次和当月 Digest，既不把半年前的旧事当成新闻，又能准确感知“用户今天又把旧项目翻出来折腾了”。
4. **分支与编辑兜底**：若用户编辑了旧消息导致 `lastMessageId` 不在当前主分支上，回退取最近未消费的尾部消息；若会话被删除，直接忽略并在下次清理孤儿水位。

## 触发调度与内容抽取

### 抽取范围（纯对话、去噪）

送给蒸馏器的会话切片**只包含纯对话文本**，彻底剔除：

- 思考过程（reasoning / thinking）
- 工具调用与工具返回（搜索结果、网页正文、沙箱输出等）
- 大附件正文（只保留 `[附件: filename]` 占位）

保留策略：**用户原话尽量完整保留**（实测冷摘要极易丢失隐式沟通偏好），助手最终纯文本回复**截断到前 150~200 字**，仅用于锚定“用户在回应什么”。

### 冷却与双轨触发

1. **24 小时冷却窗口**：每轮扫描只纳入 `updatedAt <= now - 24h`（沿用现有「1 天前更新」时间界定）且存在未消费增量的会话，避免把正在进行中的对话割裂总结。
2. **定时巡检 + 定量/定时双触发**：后端按固定间隔（如每 30 分钟）做一次纯本地元数据巡检，满足以下任一条件即启动蒸馏：
   - **定量触发**：已冷却待处理池达到 **≥ 8 个会话**，或新增纯文本累计 **≥ 6,000 字**；
   - **定时兜底**：距离上次蒸馏 **≥ 7 天**，且待处理池至少有 **1 条**已冷却增量。
3. **单批上限（保持 $O(1)$ 上下文）**：若用户集中攒了大量旧对话，单轮蒸馏按时间先后**最多取 12 个会话切片（且总文本 ≤ 12,000 字）**；落盘推进水位后，剩余切片留给后续批次继续消化。
4. **季度重锚定（Re-anchor）**：每累计产出 3 个不同月份的 Digest（或距上次重锚满 90 天且有新 Digest），用 `当前 profile` + `历史全量 digests` 跑一次重锚定，捕获跨月慢热信号、修复传话筒漂移并回压字数。若某次蒸馏后画像超过 **700 字**，自动触发一次压缩校准。

## 历史对话检索（SQLite FTS5）

复用现有的 `<用户目录>/chat.db`（`node:sqlite`），新增派生全文索引表 `chats_fts`（`session_id`、`updated_at`、`title`、`body`）：

- **中文分词**：不引入重型 C++ 分词库，直接用纯 TS 的 **ASCII 词元 + CJK 2-gram（Bigram）** 切词后写入 `unicode61`，检索时对查询词做同样切词并拼 `OR` 查询，用 `bm25(chats_fts, 3.0, 1.0)`（标题权重 3×）加时间倒序排序。
- **索引同步**：会话保存/删除时同步更新 `chats_fts`；同样只索引纯对话文本，不索引思考过程和工具返回。升级老库时在启动时建表并后台补建一次索引。
- **三个只读工具**（仅在记忆开关开启时声明）：
  - `search_chats(query, limit?)`：返回命中会话的 `session_id`、`date`、`title` 和约 200 字的命中片段。
  - `read_chat(session_id)`：按需读取指定会话的纯对话正文（超长时截断或分段）。
  - `read_monthly_digests()`：一次返回全年/历史月度摘要账本，用于“回顾之前做过哪些项目”这类宽泛盘点，避免触发十几次 `search_chats` 调用风暴。

## 配置与协议

### 配置（`config.yaml`）

新增可选的 `memory` 一节，不配时自动蒸馏关闭（仅保留 M5 手动记忆与本地 `search_chats`）：

```yaml
memory:
  # 指向 providers 里已配好的模型名；建议选推理与抽象能力强的模型（低频调用，全年仅几万 token）
  model: gpt-6.2-sol
  cooldownHours: 24
  batchMinSessions: 8
  batchMinChars: 6000
  batchMaxSessions: 12
  batchMaxChars: 12000
  maxIntervalDays: 7
```

密钥继续复用 `providers` 里的 `apiKey` / `apiKeyFile` / `apiKeyEnv`，不另存。

### 接口（在现有 `/api/memory` 上扩展）

- `GET /api/memory`：返回 `{ enabled, entries, profile, updatedAt }`（`entries` 为 M5 手动设定，`profile` 为当前动态画像）。
- `PATCH /api/memory/settings`：切换 `{ enabled }`；从 `false → true` 时后端自动推进水位。
- `PUT /api/memory/profile`：用户手动编辑动态画像，写入 `manual_edit` 事件。
- `POST /api/memory/clear`：请求体 `{ scope: 'auto' | 'all' }`，清空对应范围并推进水位。
- `POST /api/memory/distill`：可选的手动触发入口，立即消费当前已冷却的待处理池（无待处理内容时返回 204）。

## 前端界面

继续沿用设置弹窗里的「记忆」一栏和现有 `SettingCell` 控件，不引入新组件库：

- 顶部增加总开关「启用记忆」和「清除记忆」操作（带简洁确认，区分仅清自动记忆或全部清空）。
- 下方分两块：**「我的设定」**（现有 M5 手动列表）与 **「AI 对我的印象」**（展示动态画像，支持直接编辑保存；关闭总开关时整栏置灰提示）。
- 新文案同步写入 `src/i18n/zh.ts` 和 `src/i18n/en.ts`。

## 验证清单

- **单元测试（`pnpm test`）**：
  - Event Sourcing：追加事件、从 `events.jsonl` 重建 `state.json`、`parentRev` 冲突时丢弃过期蒸馏、按 `rev` 回滚。
  - 水位与防追溯：`off → on` 与 `clear` 后推进全量水位；旧对话续聊只抽增量切片并附锚点；24h 冷却过滤；单批上限切块；抽取器彻底剔除 thinking 和 tool calls。
  - FTS5 检索：CJK Bigram 切词、标题加权 BM25、同名异时会话按日期区分、会话删改同步更新索引。
  - 注入与开关：`enabled = false` 时系统提示词和工具列表与无记忆时逐字节一致。
- **集成与浏览器验证**：
  - 模拟跨月会话跑通定时/定量蒸馏和季度重锚定，确认字数稳态、零噪音污染。
  - 浏览器中验证开关切换、手动编辑画像、清除记忆、以及新对话里调用 `search_chats` / `read_monthly_digests` 的实际效果。
