# Android 工程架构与构建环境

## 仓库布局

安卓工程放在仓库根目录的 `android/` 下，协议契约与一致性验证工具放在 `tools/` 或 `shared/` 旁，与现有前后端并列：

```text
ChatBot/
├── server/                     # 现有 Node 后端（仅小幅扩展 Bearer 鉴权）
├── src/                        # 现有 Web 前端
├── shared/                     # 协议类型与纯函数（唯一事实源）
├── conformance/                # 跨语言一致性测试向量与 Quint 状态机规约
├── android/
│   ├── docker/
│   │   └── Dockerfile          # 固定版本 JDK + Android SDK 构建镜像
│   ├── gradle/libs.versions.toml
│   ├── build.gradle.kts
│   ├── settings.gradle.kts
│   └── app/
│       └── src/
│           ├── main/java/com/chatbot/android/
│           │   ├── data/       # API 客户端、SSE、Bearer 存储、Room 缓存、DataStore
│           │   ├── domain/     # 1:1 移植自 shared/session.ts 与 shared/reply.ts 的纯逻辑
│           │   │               # 以及 ChatSessionController（会话流式生命周期状态机）
│           │   └── ui/         # Jetpack Compose 页面、Markdown 渲染、主题色板、原生封装
│           └── test/           # JVM 单元测试（协议解析、跨语言一致性、真后端契约测试）
└── doc/android/                # 本文档集
```

## 技术选型与依赖

坚持「少加依赖、选成熟稳定库」的原则：

| 层次       | 选型                                                                           | 说明                                                                                           |
| ---------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| 语言与 SDK | Kotlin 2.x · `minSdk 26` · `targetSdk 35` / `36`                               | Android 8.0+ 覆盖全部现代自用机，省去大量低版本兼容代码                                        |
| UI         | Jetpack Compose BOM + Material 3 + `androidx.activity:activity-compose`        | 单 Activity（`MainActivity`），`enableEdgeToEdge()`，`windowSoftInputMode="adjustResize"`      |
| 网络与流   | `OkHttp` + `okhttp-sse` + `kotlinx.serialization`                              | 原生处理 HTTP、SSE 长连接、取消与重连；配合自定义拦截器统一注入 `Authorization: Bearer`        |
| 本地缓存   | `Room`（会话摘要与会话详情缓存）+ `DataStore`（设置与服务器配置）              | 冷启动与切换对话 0ms 先出缓存，再后台同步；Token 存 Android Keystore 加密存储                  |
| 图片加载   | `Coil 3`（共用同一个 `OkHttpClient`）                                          | 加载 `/api/files/:id` 与 `/api/workspaces/:sessionId/file` 自动带 Bearer 头，支持磁盘/内存缓存 |
| Markdown   | `commonmark-java`（GFM 表格/删除线/任务列表扩展）+ 自写块切分与 Compose 渲染器 | 将流式文本拆成独立块挂到 `LazyColumn`，已闭合块不可变零重组，见 [03-ui-ux.md](03-ui-ux.md)     |
| 数学公式   | `JLatexMath-Android`（与 DeepSeek 官方同款）                                   | 后台线程渲染为 `ImageBitmap` 并按公式文本做 LRU 缓存                                           |
| 依赖注入   | 手动 `AppContainer`（单容器构造）                                              | 自托管客户端体量可控，不必为了 DI 引入 Hilt/KAPT/KSP 编译负担                                  |

## 模块职责划分

### 1. `data/`（网络与持久化）

- **`ServerConfigStore`**：保存当前服务器 `baseUrl`（如 `https://chat.example.com` 或内网/Tailscale 地址）、`token`（加密存储）、用户偏好（选中模型、思考档位、联网开关、主题模式）。
- **`AuthInterceptor`**：只给发往当前服务器的请求（协议、主机、端口都与 `baseUrl` 一致）自动附加 `Authorization: Bearer <token>`，`/api/auth/login` 除外。Coil 用同一个 `OkHttpClient` 加载站点图标、正文外链图片，这些第三方请求原样发出，不带令牌。本服务器的接口遇到 401 时触发统一未登录状态回调，回到登录/配置页（`/api/status`、`/api/auth/login` 自己的 401 除外）。
- **`ChatApiClient`**：封装 `GET /api/status`、`POST /api/auth/login`、`GET /api/models`、`GET /api/sessions`、`GET /api/sessions/:id`、`POST /api/sessions/:id/select`、`PATCH /api/sessions/:id`、`DELETE /api/sessions/:id`、`PUT /api/files/:id`、`POST /api/chat/:turnId/stop`、`/api/memory/*` 以及两条 SSE 流（`POST /api/chat` 与 `GET /api/sessions/:id/stream`）。
- **`SessionCacheDao`（Room）**：
  - `session_summaries` 表：缓存会话列表元数据（id、title、createdAt、updatedAt）。
  - `session_snapshots` 表：缓存最近打开会话的完整 JSON，字段结构与服务端 `Session` 原样一致，避免设计两套 Schema。

### 2. `domain/`（纯逻辑与状态机）

- **`SessionTree.kt`**、**`ReplyReducer.kt`**：严格 1:1 对应 `shared/session.ts` 和 `shared/reply.ts` 的纯函数（`applyEvent`、`settleReply`、`getVisibleMessages`、`appendBranch`、`selectVersion`、`normalizeSession`、`stripCitations`、`stripPartialCitation`）。不依赖 Android SDK，全部在纯 JVM 单元测试里跑跨语言一致性校验。
- **`ChatSessionController.kt`**：掌管当前会话的 UI 状态流（`StateFlow`），负责乐观更新、开流消费、停止、断线重连（最多 5 次、间隔 1 秒）、收到空流重读会话、未受理操作回滚草稿、切换会话取消旧流但不影响后端生成。状态迁移规则由 [04-conformance.md](04-conformance.md) 里的状态机模型约束。

### 3. `ui/`（界面层）

按页面拆分：`SetupLoginScreen`（服务器地址 + 口令登录）、`ChatScreen`（抽屉 + 顶栏 + 消息列表 + 底部输入栏）、`SettingsScreen`（通用/主题/服务器信息/记忆管理）、`TablePreviewSheet` / `ImageViewerOverlay` / `TextSelectionScreen`。

## 网络安全配置

自托管站点常见两种访问方式：

1. 公网域名或 Tailscale HTTPS（标准 TLS 证书）。
2. 局域网 IP / 内网反代 HTTP（如 `http://192.168.x.x:8790`）或自签 CA 证书。

`res/xml/network_security_config.xml` 配置：

- 允许用户安装的系统/用户级 CA 证书（`<certificates src="user"/>`），方便内网自签 HTTPS。
- 允许局域网/调试用明文 HTTP，并在界面中对非 HTTPS 连接给出温和提示（不强拦，符合「信任环境从简」原则）。

## Docker 构建与真机 `adb` 工作流

宿主机不安装庞大的 Android SDK，由 `android/docker/Dockerfile` 统一固化 JDK 17 + Android Command-line Tools + 对应 `platform` / `build-tools`，并挂载 Gradle 缓存卷避免重复下载：

- **镜像构建**：`pnpm android:sdk:build`（只在升级 SDK 版本时跑一次）。
- **JVM 单元测试**（在容器内运行，无真机依赖）：`pnpm android:test`（`./gradlew testDebugUnitTest`）。
- **构建 Debug APK**：`pnpm android:build`（产出 `android/app/build/outputs/apk/debug/app-debug.apk`）。
- **安装到真机并拉起**（宿主机直接用 `adb`，不把 USB 透传进容器，更稳定）：
  ```bash
  adb install -r android/app/build/outputs/apk/debug/app-debug.apk
  adb shell am start -n com.chatbot.android/.MainActivity
  ```
- **真机联调本地开发后端**：如果手机通过 USB 连接开发机，直接用 `adb reverse tcp:8790 tcp:8790`，手机里服务器地址填 `http://127.0.0.1:8790` 就能零配置直连本机 `pnpm dev` 后端。
- **CI 集成**：`.github/workflows/ci.yml` 增加 `android` job（跑协议契约校验、跨语言一致性向量、`./gradlew testDebugUnitTest` 及 Debug APK 构建并上传 artifact，方便随时从 Actions 下载安装）。
