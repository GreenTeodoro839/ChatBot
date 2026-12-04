# 项目文档

本项目把 DeepSeek 开源的 chat-demo（MIT 协议）改造成自托管聊天站：多模型对话、联网搜索、每个对话一个 shell 沙箱来处理文件、跨对话的用户记忆。方案于 2026-11-28 定稿，M0 到 M2 当天完成，M3、M4、M5 于 2026-11-29 完成，下一步是 M6。

文档按主题拆成了小文件。做哪部分就读哪一份，不必全部加载。

## 什么时候读哪份

| 文件                                                         | 内容                                                                   | 什么时候读                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------- | -------------------------------------------- |
| [plan/00-background.md](plan/00-background.md)               | 背景、目标、已定的决策、限制从简、明确不做的事                         | 第一次接手这个项目                           |
| [plan/01-architecture.md](plan/01-architecture.md)           | 整体架构、仓库布局、配置、前端和隔离方面的约束                         | 第一次接手这个项目                           |
| [plan/02-protocol.md](plan/02-protocol.md)                   | 前后端协议：聊天请求、流式事件、历史回放、其余接口                     | 改动前后端接口时                             |
| [plan/30-pi-ai.md](plan/30-pi-ai.md)                         | pi-ai 的接口和容易踩的坑                                               | 用到 pi-ai 时，从 M1 起                      |
| [plan/10-m0-skeleton.md](plan/10-m0-skeleton.md)             | M0 工程骨架                                                            | 开始写代码之前                               |
| [plan/11-m1-login-chat.md](plan/11-m1-login-chat.md)         | M1 登录和多模型对话                                                    | 做 M1 时                                     |
| [plan/12-m2-tools-search.md](plan/12-m2-tools-search.md)     | M2 工具循环和联网搜索                                                  | 做 M2 时                                     |
| [plan/13-m3-sandbox-files.md](plan/13-m3-sandbox-files.md)   | M3 沙箱和文件处理                                                      | 做 M3 时；改沙箱或附件时                     |
| [plan/14-m4-storage.md](plan/14-m4-storage.md)               | M4 聊天记录存到后端                                                    | 做 M4 时                                     |
| [plan/15-web-backends.md](plan/15-web-backends.md)           | 搜索和读网页的后端：DeepSeek、Anthropic 服务端搜索、本地抓取           | 改配置、换后端或改这块代码时                 |
| [plan/16-m5-memory.md](plan/16-m5-memory.md)                 | M5 用户级记忆                                                          | 做 M5 时                                     |
| [plan/17-m6-wrap-up.md](plan/17-m6-wrap-up.md)               | M6 收尾                                                                | 做 M6 时                                     |
| [plan/18-on-demand-loading.md](plan/18-on-demand-loading.md) | 按需加载：沙箱的三种模式、文本附件内联、提示词和实测                   | 改工具声明、系统提示词或附件处理时           |
| [plan/19-backend-sessions.md](plan/19-backend-sessions.md)   | 对话由后端掌管：只传操作、断开不中止、接上实时输出                     | 改聊天流程、流的处理或保存时机时             |
| [plan/20-verification.md](plan/20-verification.md)           | 整体验证清单                                                           | 每个里程碑结束时，以及全部完成后             |
| [plan/21-risks.md](plan/21-risks.md)                         | 已知风险和应对                                                         | 实现中碰到对应问题时                         |
| [plan/22-session-url.md](plan/22-session-url.md)             | 会话地址 `/s/<id>`、返回/前进和地址同步                                | 改路由、切换会话或处理返回/前进时            |
| [plan/23-model-names.md](plan/23-model-names.md)             | 模型按名字识别：前端只看名字，名字必须唯一                             | 改模型列表、聊天请求里的模型或配置里的名字时 |
| [plan/24-open-source.md](plan/24-open-source.md)             | 开源仓库、CI 工作流、沙箱镜像发布到 ghcr、README 的两份要同步          | 改工作流、Dockerfile、README 或发版本时      |
| [plan/25-auto-memory.md](plan/25-auto-memory.md)             | 自动记忆与历史检索：四层结构、开关清除、Event Sourcing、水位与触发     | 做自动记忆、历史检索或改记忆存储与设置页时   |
| [plan/26-memory-prompts.md](plan/26-memory-prompts.md)       | 自动记忆提示词参考：滚动蒸馏、季度重锚定、系统注入与工具描述           | 调优蒸馏/重锚提示词或检索工具描述时          |
| [plan/27-docker-deploy.md](plan/27-docker-deploy.md)         | Docker 应用镜像、环境变量分层启动、Compose/Caddy、CI 双镜像            | 改部署、Dockerfile、启动配置或 README 时     |
| [plan/28-admin-panel.md](plan/28-admin-panel.md)             | 管理后台：隔离边界、独立登录、密钥掩码、配置热更新、供应商向导         | 改 `/admin`、后台接口或配置保存时            |
| [plan/29-multi-user.md](plan/29-multi-user.md)               | 多用户：口令即身份、令牌、每个用户一份数据和沙箱、后台的用户接口与界面 | 改登录、用户、数据目录或沙箱容器名时         |

## Android 客户端

原生 Android App（Kotlin + Jetpack Compose）放在 `android/` 目录，方案按主题拆在 `doc/android/`：

| 文件                                                     | 内容                                                                     | 什么时候读                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------- |
| [android/00-overview.md](android/00-overview.md)         | 背景、目标、技术选型（对照 DeepSeek v2.6.1 架构）与已定决策              | 第一次接手 Android 客户端              |
| [android/01-architecture.md](android/01-architecture.md) | 目录布局、依赖选型、模块职责、Docker Android SDK 构建与真机 `adb` 调试流 | 搭建工程、改分层或配构建环境时         |
| [android/02-bearer-auth.md](android/02-bearer-auth.md)   | 后端 `Authorization: Bearer` 鉴权扩展与 Android 令牌处理                 | 改后端登录鉴权或客户端认证拦截器时     |
| [android/03-ui-ux.md](android/03-ui-ux.md)               | 块级流式 Markdown、防抢手指滚底、软键盘/IME、BottomSheet、自托管特色界面 | 实现或打磨 Android 界面与交互时        |
| [android/04-conformance.md](android/04-conformance.md)   | 防脱节体系：协议单一事实源、跨语言一致性向量、Quint 状态机轻量形式化验证 | 改协议、写一致性测试或维护状态机规约时 |
| [android/10-milestones.md](android/10-milestones.md)     | A0–A3 里程碑拆分与每阶段的自动化/真机 `adb` 验证清单                     | 开始每个 Android 里程碑之前与验收时    |

里程碑依次是 M0、M1、M2、M3、M4、M5、M6（Web 与后端）以及 A0、A1、A2、A3（Android），每个单独可验证。工作方式、测试规则和代码约定见仓库根目录的 [AGENTS.md](../AGENTS.md)。
