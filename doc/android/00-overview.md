# Android 客户端：背景、目标与已定决策

## 现状与动机

当前 WebUI（[01-architecture.md](../plan/01-architecture.md)）基于 DeepSeek 开源的 chat-demo 改造，在桌面浏览器上体验完整，但在安卓 Chrome 上存在几类结构性痛点：

- **软键盘与视口竞争**：依赖 `visualViewport` 动态改 CSS 变量并拦截 `touchmove`（`src/app/viewport.ts`），与安卓 Chrome 地址栏伸缩及输入法动画不同步，容易闪跳或吞滚动。
- **流式 Markdown 掉帧**：每次增量都全量重跑 `toMdAst` 与 React diff，靠最长 2 秒的动态节流硬撑（`src/components/markdown/useThrottleMarkdownRender.ts`），长回答在手机上卡顿明显。
- **自动滚底抢手指**：`ResizeObserver` 强行把 `scrollTop` 拉到底部，在移动端惯性滚动（fling）中会与用户手指对抗。
- **交互为桌面设计**：抽屉不支持跟手侧滑、全面屏右滑返回触发浏览器后退、模型与思考档位挤在窄栏、附件删除依赖 `:hover`。

与此同时，对官方 DeepSeek 安卓包（`com.deepseek.chat` v2.6.1）的架构分析表明，其丝滑体验的关键在于：**100% 原生 Kotlin + Jetpack Compose**、Edge-to-Edge 原生键盘动画、按块/区间增量 Markdown 解析 + 原生公式渲染（`JLatexMath`）、本地数据库缓存秒开，以及用原生 `AppCompatEditText` 兜底中文输入法焦点与返回键。

而本项目后端已经将状态收敛到服务端（[19-backend-sessions.md](../plan/19-backend-sessions.md)）：客户端只发操作指令并消费 SSE 流，切后台断流不影响生成，切回前台通过 `GET /api/sessions/:id/stream` 续接。这让原生安卓客户端可以做到很薄、很轻，并且和 Web 端天然同步。

## 目标

做一个面向自托管站点的原生安卓 App：

- **丝滑度对齐 DeepSeek 官方 App**：120Hz 原生列表、跟手侧滑抽屉、跟手软键盘动画、不抢手指的自动贴底、流式 Markdown 渲染不卡顿不抖动。
- **功能对齐现有自托管站**：多供应商多模型与思考档位、深度思考折叠、联网搜索与来源引用、沙箱工具步骤与工作区产出文件预览/下载、图片/文件上传、消息分支切换与编辑重发、用户记忆管理。
- **防脱节**：通过单一协议事实源、跨语言一致性测试向量与轻量状态机验证，确保后端/协议演进时安卓端不会静默漂移（见 [04-conformance.md](04-conformance.md)）。

## 已定决策

| 事项       | 决定                                                        | 理由                                                                                                                  |
| ---------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 平台范围   | **仅做 Android，不做 iOS**                                  | 明确没有 iOS 需求，不需要跨平台抽象包袱                                                                               |
| 技术栈     | **原生 Kotlin + Jetpack Compose + Material 3**              | 与 DeepSeek 官方 App 同路线，软键盘、中文 IME、手势与列表性能最好，包体轻（约 10 MB 级）                              |
| 仓库位置   | **放在本仓库 `android/` 目录**                              | 与 `server/`、`src/`、`shared/` 同仓，协议改动可在同一次提交和同一套 CI 里同步校验                                    |
| 后端鉴权   | **新增 `Authorization: Bearer` 支持**，保留 Web Cookie 不变 | 比客户端维护 CookieJar 更直观、易测试，也方便图片加载与 SSE 客户端统一带头，见 [02-bearer-auth.md](02-bearer-auth.md) |
| 构建与验证 | **Docker 封装 Android SDK + 真机 `adb` 实测**               | 宿主机保持干净、构建环境可复现；改动 UI 后直接装到真机验证手感和真机输入法                                            |
| 视觉风格   | 沿用 `src/app/theme.css` 的浅色/深色色板                    | 与 Web 端保持同一套 DeepSeek 视觉语言，控件交互改为安卓原生范式（BottomSheet、原生抽屉、长按菜单）                    |
| 防脱节策略 | **协议契约校验 + 跨语言差分向量 + Quint 轻量状态机模型**    | 不上重型代码级定理证明（Coq/Lean），把验证成本花在协议字段、纯函数归并和并发流状态机三处高风险点                      |

## 明确不做的

- **不做 iOS / 跨平台（Flutter / RN / CMP）**，不为未计划的平台增加适配层。
- **不做语音实时通话（TRTC）**、第三方登录、埋点/APM、风控/验证码等商业 App 模块。
- **不把整段对话塞进 WebView**；仅在遇到 Mermaid 图表时按需使用轻量 WebView 卡片。
- **不引入账号体系**，沿用现有的口令（或无口令）自托管模式，仅增加「服务器地址配置」入口；2026-12-04 起口令可以有多个，见文末的「多用户」。
- **不实现历史压缩包导出/导入**（低频管理操作留在 Web 端即可）。

## 多用户（2026-12-04）

后端改成按登录口令区分的多用户，规则见 [../plan/29-multi-user.md](../plan/29-multi-user.md)。对 App 的影响：

- 令牌变成四段（`用户id.过期时间.随机串.签名`），App 仍然把它当成不透明字符串；`users.json` 取代了原来的 `config.auth`。
- 改口令或删除用户只让这个用户的 Cookie 和 Bearer 令牌失效，同站的其他用户不受影响。
- `AppCoordinator` 在 401、冷启动或重新探测时服务器说令牌已失效、登录成功这三种情况下清掉 Room 里的会话缓存，避免换人登录后先看到上一个人的会话。
