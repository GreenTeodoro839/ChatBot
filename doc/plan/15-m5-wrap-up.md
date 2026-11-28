# M5 收尾

目标：补齐细节，写测试和文档，整体走一遍。

## 功能

- 会话标题：默认取第一条提问的第一行，不超过 30 个字。配置了 `title.model` 时，首轮结束后用它生成，10 秒超时，失败就回退到默认做法。
- 上下文裁剪：估算 token 数（字符数除以 2），超过模型上下文窗口的六成时，从最早的轮次开始整轮丢弃。一轮里的工具调用和结果要么都留，要么都丢。
- 历史导出：在 `history/toArchive.ts` 里把 `web_search`、`web_fetch` 两种 `ToolPart` 转成归档格式里已有的搜索、打开网页片段。命令和文件操作的步骤不导出，界面上的说明文案要写清楚。
- 语音：`/api/speech/asr`、`/api/speech/tts` 把请求转发到 DeepSeek 的 `/v1/tools/asr`、`/v1/tools/tts`。配置了 DeepSeek 密钥时才显示语音按钮。

## 测试

用 `node --test`，放在 `server/test/`：

- 上下文构造和裁剪
- 流式事件的编码
- 工具输出的截断
- 搜索适配器，模拟请求
- 登录和 Cookie
- 循环，用假模型按脚本吐事件
- 沙箱的路径规则
- 会话存储的版本号和引用计数

## 文档

- 重写根目录的 `README.md`：功能、准备工作（Node 26、Docker）、配置说明、构建和启动、systemd 单元示例、反向代理和 HTTPS、沙箱说明（默认联网，能访问局域网；怎么设资源上限）、怎么扩展沙箱镜像。
- `deploy/chatbot.service`。

## 验证

按 [20-verification.md](20-verification.md) 整体走一遍。
