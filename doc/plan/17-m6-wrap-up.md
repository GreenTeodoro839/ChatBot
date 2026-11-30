# M6 收尾

目标：补齐细节，写测试和文档，整体走一遍。

## 功能

- 会话标题：默认取第一条提问的第一行，不超过 30 个字。配置了 `title.model` 时，首轮结束后用它生成，10 秒超时，失败就回退到默认做法。
- 上下文裁剪：估算 token 数（字符数除以 2），超过模型上下文窗口的六成时，从最早的轮次开始整轮丢弃。一轮里的工具调用和结果要么都留，要么都丢。供应商报超出上下文时也走这条路径，裁剪后重试一次。
- 清理：没人引用的上传文件（上传超过一天，没有任何会话引用）、删会话时没删掉的容器和工作区、已经不存在的会话留下的容器和工作区。没完成的导入在 M4 里由后端启动时清掉。
- 备份：README 里写明两种做法。停服务后拷走整个数据目录；或者不停服务，用 `VACUUM INTO` 导出一份 `chat.db`。运行中不能只拷 `chat.db`，原因见 [21-risks.md](21-risks.md)。
- 历史导出：在 `history/toArchive.ts` 里把 `web_search`、`web_fetch` 两种 `ToolPart` 转成归档格式里已有的搜索、打开网页片段。命令和文件操作的步骤不导出，界面上的说明文案要写清楚。如果转换太繁琐，就只导出正文和思考。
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
- 记忆的注入和增改删

## 文档

- 重写根目录的 `README.md`：功能、准备工作（Node 26、Docker）、配置说明、构建和启动、systemd 单元示例、反向代理和 HTTPS、沙箱说明（默认联网，能访问局域网；怎么设资源上限）、怎么扩展沙箱镜像。
- 反向代理要写明两点：关闭响应缓冲（nginx 是 `proxy_buffering off`），并把读超时调长，否则流式输出会被攒着或被掐断。
- `deploy/chatbot.service`。
- 2026-11-30 开源时已经做了：`README.md`（英文）和 `README.zh-CN.md`（中文）重写，两份内容一致，改一份要同步另一份；`deploy/chatbot.service` 已有。上面要求的各项都在，另外加了 CI 发布的沙箱镜像、数据与备份（[21-risks.md](21-risks.md) 的第 12 条）和安全须知。反向代理还写了第三点：`Host` 用 `$http_host` 原样传递，后端拿它核对 `Origin`，端口对不上会返回 403。单元文件用 `systemd-analyze verify` 查过，`ExecStart` 和 `WorkingDirectory` 在用户级的临时单元里用私有配置跑通过；系统级的安装（建用户、加 docker 组）要 root，没有实测。M6 的新功能做完后补进两份 README。

## 验证

按 [20-verification.md](20-verification.md) 整体走一遍。
