# Android 里程碑与验证计划

按「先打通端到端与防脱节地基 → 再补齐全部能力 → 最后做原生体验精雕」的顺序分 4 个里程碑推进，每个里程碑都可以独立编译、跑自动化测试并装到真机上实测。

---

## A0：后端 Bearer 鉴权、防脱节地基与构建骨架

**目标**：让后端原生支持 Bearer，搭好 Docker Android SDK 构建环境、Gradle 骨架、协议契约检查和空壳 APK，并能在真机上装起来打开。

**任务**：

- 后端按 [02-bearer-auth.md](02-bearer-auth.md) 实现 `Authorization: Bearer` 鉴权与 `POST /api/auth/login` 的 `bearer` 模式，补齐单元测试。
- 新增 `conformance/`：
  - `scripts/check-protocol-contract.mjs` 生成与校验 `conformance/protocol-manifest.json`。
  - `conformance/generate-vectors.ts` 生成 `conformance/vectors.json`（覆盖 `applyEvent`、`settleReply`、分支树、引用裁剪）。
  - 编写 `conformance/session_fsm.qnt` 并导出首批边界 trace 到 `conformance/fsm-traces.json`。
- 新增 `android/docker/Dockerfile` 与根目录快捷脚本（`android:sdk:build`、`android:test`、`android:build`）。
- 初始化 `android/` Gradle + Kotlin + Jetpack Compose 工程骨架，配置 `theme.css` 色板与 `network_security_config.xml`。
- 1:1 实现 `domain/` 下的协议模型、`SessionTree.kt`、`ReplyReducer.kt`，跑通 `ProtocolContractTest` 与 `ConformanceVectorTest`。
- 更新 `.github/workflows/ci.yml` 加入 Android 单元测试与 APK 构建。

**验证**：

- `pnpm type && pnpm lint && pnpm test` 全部通过。
- Docker 内 `pnpm android:test` 全部通过（含协议清单校验与跨语言向量逐字段比对）。
- `pnpm android:build` 产出 Debug APK，`adb install` 装到真机后正常启动，浅色/深色主题切换正常。

---

## A1：能日用的丝滑 MVP（登录、会话列表、流式对话）

**目标**：完成日常聊天闭环，核心交互（软键盘、侧滑抽屉、流式 Markdown、自动贴底、断线重连）达到丝滑可用标准。

**任务**：

- **连接与登录页**：填写服务器地址、探测 `GET /api/status`、口令登录拿 Bearer Token 并加密保存；已登录后冷启动直接进聊天页。
- **侧滑抽屉（`ModalNavigationDrawer`）**：拉取 `GET /api/sessions`，按时间分组展示，支持新建对话、切换对话、本地搜索、长按重命名与删除。
- **核心聊天状态机（`ChatSessionController`）**：乐观更新、`POST /api/chat` SSE 消费、停止生成（`POST /api/chat/:turnId/stop`）、切后台/断网后 `GET /api/sessions/:id/stream` 重接、未受理操作回滚草稿。跑通 `fsm-traces.json` 自动化回放测试。
- **底部输入栏与模型/开关切换**：支持自动增高输入框（含 `imePadding` 跟手动画）、模型选择 BottomSheet、思考开关/档位 BottomSheet、联网开关、发送/停止按钮。
- **块级流式 Markdown 渲染**：50ms 节流 + 已闭合块冻结 + 段落/标题/列表/引用/链接 + 代码块横向滚动、轻量语法高亮与一键复制 + 深度思考折叠卡片 + 绝不抢手指的自动贴底与回到底部按钮。

**真机验证（`adb`）**：

1. `adb reverse tcp:8790 tcp:8790` 连本机后端（及直连实际自托管服务器），完成地址配置与口令登录；杀掉 App 重开免登录直进。
2. 发起长回答（开启深度思考）：观察流式渲染流畅度、思考块计时与折叠；流式输出中途手指上滑浏览旧内容，确认**不被拉回底部**，点「回到底部」恢复贴底。
3. 生成中途切到微信/锁屏 10 秒再切回 App，确认自动接上实时输出并完整落盘；生成中点停止，确认立刻停住且状态正确。
4. 在不同国产输入法下反复弹起/收起键盘、按系统返回键，确认输入框不遮挡、不闪跳、不丢候选词；从左边缘跟手右滑拉出抽屉、右滑返回先关抽屉不直接退出。
5. 同时打开电脑 Web 端与手机 App 看同一个会话：一端发消息或停止，另一端状态一致。

---

## A2：完整能力对齐（缓存秒开、公式表格、搜索与沙箱、附件、分支）

**目标**：补齐 Web 端全部日常高频功能，离线打开和切换会话零白屏。

**任务**：

- **Room 本地缓存**：缓存会话列表与最近会话详情，启动与切换先渲染缓存再静默刷新。
- **LaTeX 与表格**：集成 `JLatexMath-Android`（后台渲染 + LRU 缓存）渲染行内与块级数学公式；支持 GFM 表格与点击全屏横向预览页。
- **搜索与沙箱工具展示**：联网搜索/读网页合并步骤条 + 来源 BottomSheet + 正文 `[citation:N]` 点击跳转来源 + Chrome Custom Tabs 打开网页；沙箱 `bash`/`read_file`/`write_file` 等工具折叠时间线与实时滚动日志。
- **附件与工作区产出文件**：拍照/相册/文件选择器上传（图片端侧压缩，`PUT /api/files/:id`），草稿缩略图常显删除与重试；消息图片与工作区产出图片支持全屏双指缩放预览，非图片产出文件支持一键下载并用系统应用打开。
- **消息分支与编辑**：支持编辑提问、重新生成、分支 `< 1/2 >` 切换（并保持锚点不乱跳）、长按消息菜单（复制、查看 token 用量）。

**真机验证（`adb`）**：

1. 飞行模式下打开 App，确认侧栏与最近会话 0ms 展示缓存内容，联网后自动同步。
2. 问一道带复杂 LaTeX 公式和宽 Markdown 表格的题，确认公式清晰无截断、点击表格可全屏横向查看。
3. 开联网问最新新闻，确认搜索步骤条、正文角标、来源列表 BottomSheet 与外部跳转全部正常。
4. 手机相册选图或传 CSV 让沙箱跑 Python 画图，确认命令输出实时更新、产出图片可全屏双指缩放、文件可下载到系统目录并打开。
5. 对同一条提问重新生成与编辑提问，来回切换分支并与 Web 端交叉核对路径一致。

---

## A3：原生体验进阶（记忆管理、系统分享、自由选词、Mermaid、性能调优）

**目标**：把手机端独有体验补齐到极致。

**任务**：

- **设置与记忆管理页**：服务器切换/登出、主题切换、完整接入 `/api/memory*`（总开关、清除自动/全部记忆、固定设定增删改、动态画像查看与编辑）。
- **系统分享接入**：`ShareProxyActivity` 处理 `ACTION_SEND` / `ACTION_SEND_MULTIPLE`，从其他 App 分享文字、图片、PDF 直接进入新对话草稿。
- **自由选词页**：长按消息点「自由选词」进入纯文本自由拖选页，解决移动端在复杂富文本里难以精确选词复制的痛点。
- **Mermaid 按需渲染**：识别 ` ```mermaid ` 代码块，按需加载轻量本地 WebView 渲染图表并支持放大。
- **性能打磨**：检查长对话（50+ 轮）内存占用与重组次数，视需要补充 Baseline Profile 优化冷启动和滑动帧率。

**真机验证（`adb`）**：

1. 在设置页添加/编辑/关闭/清除记忆，开新对话确认生效与关闭后不再注入。
2. 在系统相册和浏览器里点「分享 → 本站 App」，确认图片/文字自动落进新对话输入框。
3. 长按长回答点「自由选词」，精准拖选其中一段文字复制成功。
4. 让模型画一张 Mermaid 流程图，确认正常渲染且滚动列表无明显卡顿。
