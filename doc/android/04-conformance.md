# 防脱节体系：契约、跨语言差分与轻量形式化验证

本仓库前后端和 Web 共用 TypeScript（`shared/`），而 Android 客户端使用 Kotlin。如果不建立自动化约束，后端后续迭代（加事件、改字段、调状态机边界）很容易让 Android 端静默脱节。

这里**不采用** Coq / Lean / Dafny 这类代码级定理证明（维护成本远高于收益，且规约容易先于代码过时），而是建立**三层自动化防脱节体系**，把每一类脱节都卡死在编译期或 CI 里。

---

## 层 1：协议单一事实源与编译期穷举

以 `shared/protocol.ts` 和 `shared/session.ts` 为唯一真相源，消灭“文档写了、代码没改”的人肉同步：

1. **协议快照与 Schema 校验**
   - 新增脚本 `scripts/check-protocol-contract.mjs`（纳入 `pnpm test` 与 CI）：解析 `shared/protocol.ts` 和 `shared/session.ts` 中的联合类型枚举值（全部 `ChatEvent['type']`、`ChatErrorKind`、`ReplyStatus`、`ReplyStopReason`、`ToolStatus`、`ReasoningLevel`、`ChatCommand['op']`）以及 `server/src/http/` 注册的 `/api/*` 路由清单，输出一份规范化的 `conformance/protocol-manifest.json`。
   - 检查规则：
     - 改动 `shared/protocol.ts` 或路由后未更新 `protocol-manifest.json`，CI 直接失败。
     - Android 端 `ProtocolContractTest` 在 JVM 单测里读取 `conformance/protocol-manifest.json`，通过反射/序列化注册表断言：**Kotlin 的 `sealed interface ChatEvent`、`ChatErrorKind`、`ReplyBlock` 覆盖清单中的每一个成员，缺一个就红灯**。
2. **Kotlin 端编译期防漏**
   - `ChatEvent`、`ReplyBlock`、`ChatCommand` 在 Kotlin 中统一定义为 `sealed interface`（配合 `kotlinx.serialization` 的 `@SerialName` 多态区分器）。
   - `ReplyReducer` 和 UI 渲染层对 `sealed` 类型使用无 `else` 的穷举 `when`：只要新增一种事件或块类型，Kotlin 编译器直接报错，强制处理（哪怕显式写忽略注释）。
   - 对未知的未来字段开启 `ignoreUnknownKeys = true`（确保旧版 APK 面对新版后端也能平滑降级不崩溃），但对已知结构在单测中启用严格反序列化校验。

---

## 层 2：跨语言一致性测试向量（Differential / Conformance）

`shared/reply.ts` 和 `shared/session.ts` 里的纯函数在 Android 端有一份 1:1 的 Kotlin 实现。我们直接把 **TypeScript 实现当作参考真值（Reference Oracle）**，用共享黄金用例消除两端行为偏差：

### 覆盖范围

- `applyEvent`：完整流式事件序列（`start` → `thinking_*` → `tool_*` 含 64KB 截断 → `text_*` → `usage` → `done`）、乱序/非法 `index` 跳过、重复 `thinking_end` 忽略、未知事件跳过。
- `settleReply`：`done` / `stopped` / `error` 三种收尾，未闭合思考块补 `endedAt`，运行中工具块在非 `done` 时标为 `error`，旧版 `stopReason: 'refusal'` 丢弃正文与思考。
- `SessionTree`：`normalizeSession`（线性会话转树、旧版字段清理）、`getVisibleMessages`、`appendBranch`、`selectVersion`（多层嵌套分支恢复原有子选择、非法节点无副作用）。
- 文本裁剪：`stripCitations`、`stripCitationMentions`、`stripPartialCitation`（覆盖所有半截前缀如 `[c`、`[citation:`、`[citation:12` 以及普通 `[link]` 不误伤）。

### 运行方式

1. `conformance/generate-vectors.ts` 用 Node 运行真实 `shared/reply.ts` 与 `shared/session.ts`，生成：
   - 一组精心构造的手工边界用例；
   - 一组**固定种子的伪随机事件流 Fuzz 用例**（例如 100 组随机交替的 thinking / text / tool / error / stop 序列与分支树操作）。
   - 输出确定性 JSON 文件 `conformance/vectors.json`（进 git 追踪变更，CI 校验生成结果与已提交文件一致）。
2. Android 的 `ConformanceVectorTest.kt` 在 JVM 单测里读取 `conformance/vectors.json`，用 Kotlin 实现逐条执行，将输出序列化为规范 JSON 与预期结果做**逐字段精确比对**。

---

## 层 3：并发状态机轻量形式化验证（Quint + 模型驱动回放）

手机端最隐蔽的 bug 不在 JSON 解析，而在**异步网络 + 生命周期竞态**（[19-backend-sessions.md](../plan/19-backend-sessions.md) 中已经暴露过多处这类边界）。针对核心状态机 `ChatSessionController`（约 150 行逻辑），引入轻量级形式化建模工具 **Quint**（TLA+ 家族，语法接近 TypeScript，无需学复杂数学符号）：

### 建模边界（`conformance/session_fsm.qnt`）

只抽象影响正确性的核心状态，不涉及 UI 细节：

- **服务端状态**：`serverSession`（持久化消息树）、`activeTurn`（当前进行中的轮次与事件缓冲）。
- **客户端状态**：`activeSessionId`、`displayedSession`、`draftText`、`streamState`（`Idle | Sending | Streaming | Reconnecting`）、`optimisticPending`（是否有未收到 `start` 的乐观写入）、`appLifecycle`（`Foreground | Background`）。
- **并发动作**：用户发送/编辑/重生成、点击停止、切换会话、App 切后台/回前台、网络断开、服务端落盘/发 `start`/发增量/发 `done`/`error`/返回 `409`、另一台设备（Web 端）并发停止或删除会话。

### 必须通过模型检验的核心不变量（Invariants）

1. **无永久卡死（No Stuck Streaming）**：当服务端没有该会话的进行中轮次，且客户端处于前台稳定态时，界面上的回复绝不会永久停留在 `pending` 或 `streaming`。
2. **会话零串台（Session Isolation）**：切换会话后，旧会话迟到的 SSE 事件、重连响应或缓存回调绝不会写入当前展示的会话。
3. **未受理必回滚（Safe Optimistic Rollback）**：`send` 请求在收到 `start` 前断开，且重接 `/stream` 返回 404、重读会话不含该 `replyId` 时，本地乐观消息必然撤回，且用户输入文字恢复回草稿不丢失。
4. **已受理必收敛（Eventual Convergence）**：一旦后端受理了一轮生成，无论期间手机断网、切后台、杀进程再重开，最终展示状态必然与服务端持久化会话完全一致。
5. **单会话单活流（Single Stream Invariant）**：任意时刻客户端对同一会话至多维护一条活跃 SSE 连接，不会出现重复订阅导致的重复追加。

### 落地方式：模型驱动测试（MBT）+ 真实后端契约测试

- **静态检验**：在开发阶段与修改状态机逻辑时，用 Quint 跑随机模拟与有界模型检验（Apalache/Quint simulator），验证 5 条不变量无反例。
- **Trace 沉淀为活测试**：把 Quint 生成的代表性边界动作序列（包括断网重连、空流 404、并发切会话、异端停止）导出到 `conformance/fsm-traces.json`。
- **真实后端回放**：Android JVM 集成测试（`BackendContractTest.kt`）拉起一个带 `fake-upstream` 的本地 Node 测试后端（复用 `server/test/fake-upstream.ts`），驱动真实的 `ChatApiClient + ChatSessionController` 按 trace 执行，验证真实 HTTP/SSE 栈与状态机模型完全吻合。

---

## CI 门禁总览

`.github/workflows/ci.yml` 中，以下检查全部自动化执行，任一失败阻止合入：

1. `pnpm type && pnpm lint && pnpm test`（含 Bearer 鉴权与 `protocol-manifest.json` / `vectors.json` 一致性检查）。
2. `android` job（基于 JDK + Android SDK）：
   - `ProtocolContractTest`（协议字段、联合类型、路由覆盖检查）
   - `ConformanceVectorTest`（TS vs Kotlin 跨语言差分向量比对）
   - `ChatSessionControllerTest`（含 `fsm-traces.json` 边界状态机回放）
   - `./gradlew assembleDebug`（确保 Debug APK 始终可编出）
