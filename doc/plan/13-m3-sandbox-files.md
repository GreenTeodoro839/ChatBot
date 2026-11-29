# M3 沙箱和文件处理

目标：上传附件后，模型能在对话专属的沙箱里跑命令处理文件。命令和输出在界面里可见，产出的文件可以下载。

本文里的 docker 命令是设计意图，还没有在真实的 Docker 上验证过。M3 实现时逐条验证，再回来把本文定稿。下文的 `<数据目录>` 指 `data/users/<用户id>`。

## 沙箱镜像

`sandbox/Dockerfile`，镜像名 `chatbot-sandbox:local`，用 `pnpm sandbox:build` 构建。内容：Python 3.13（numpy、pandas、openpyxl、matplotlib、pypdf、python-docx、python-pptx、pillow、requests）、Node 22、curl、wget、git、jq、zip、unzip、poppler-utils、imagemagick、中文字体（`fonts-noto-cjk`）。基础镜像和 pip 源通过构建参数换成镜像站。

镜像里带一个小工具 `sandbox/tools.py`，装在 `/opt/chatbot/tools.py`。它有四个子命令：`cat --path`、`read --path`、`write --path`（内容从 stdin 读）、`list --since <时间>`。路径都在容器里解析。

## 容器

每个对话一个容器，名字是 `chatbot-sb-<会话id>`，标签 `chatbot.sandbox=1`。第一次用到沙箱工具时才启动。

```
docker run -d --init --name chatbot-sb-<会话id>
  --label chatbot.sandbox=1
  --cap-drop ALL --security-opt no-new-privileges
  --pids-limit 1024
  --network chatbot-sandbox-net
  --env HOME=/tmp/home --env LANG=C.UTF-8
  --env PYTHONUNBUFFERED=1 --env MPLBACKEND=Agg
  --workdir /home/agent/workspace
  --mount type=bind,src=<数据目录>/workspaces/<会话id>/files,dst=/home/agent/workspace
  --mount type=bind,src=<数据目录>/workspaces/<会话id>/uploads,dst=/home/agent/workspace/uploads,readonly
  --log-driver none
  chatbot-sandbox:local sleep infinity
```

- 主进程以 root 运行 `sleep infinity`，但没有任何能力。命令以宿主机上运行后端的那个 uid 执行，写进工作区的文件归后端的用户所有。
- 执行命令：命令内容经 stdin 传进去，避免超长命令撞上参数长度上限。写法是 `docker exec -i --user <uid>:<gid> --workdir /home/agent/workspace <容器名> /bin/bash --noprofile --norc -s`。Node 里用 `spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })`，不加 `-t`，stdout 和 stderr 分开读，退出码取 `close` 事件的值。
- 超时或用户点停止：以沙箱用户的身份在容器里执行 `kill -KILL -- -1`，杀掉这个用户的全部进程。同一个 uid 之间发信号不需要任何能力。PID 1 是 root 的 docker-init，不受影响。
- 联网：后端启动时建一个 bridge 网络 `chatbot-sandbox-net`，容器直接接在里面。开箱就能上网，也能访问局域网。没有联网开关。
- 资源上限：内存和 CPU 默认不限，进程数上限 1024。配置里可以给内存和 CPU 设上限。
- 闲置：超过 30 分钟（可配置）没用的容器执行 `docker stop`，不删除，下次用时 `docker start`。这样沙箱里 `pip install` 装的东西在闲置之后还在。
- 后端启动时：对所有带标签的容器执行 `docker stop`，清掉上次留下的进程。容器和工作区都保留。
- 删除会话：先 `docker rm -f`，再删工作区目录。挂载中的目录直接删会删不干净。
- Docker 不可用或镜像不存在：沙箱工具不注册，`/api/models` 里 `sandbox.available` 报 `false`，界面上提示先执行 `pnpm sandbox:build`。不在运行时自动构建镜像。

## 宿主机和工作区之间

工作区有两个目录。`uploads/` 由宿主机写入用户上传的文件，在沙箱里只读。`files/` 沙箱可写，模型把产出放在这里。

宿主机不解析 `files/` 里的路径，所有读写都通过容器里的 `tools.py`：

- 读取和下载：`docker exec <容器名> /opt/chatbot/tools.py cat --path <路径>`，输出直接接到 HTTP 响应上。容器没在运行时先 `docker start`。
- 下载响应的 `Content-Type` 按扩展名从白名单里取，不看文件内容。响应带 `Content-Security-Policy: sandbox`，这样模型生成的 HTML 或 SVG 在本站的域名下打开时跑不了脚本。图片和 PDF 直接显示，其余作为附件下载。
- `read_file`、`write_file`、`list_dir` 也走 `tools.py`。
- 列出本轮产出：轮次开始时记下时间，结束时执行 `tools.py list --since <时间>`。
- 删除工作区目录用不跟随符号链接的递归删除。

## 工具

| 工具             | 参数                                           | 说明                                                           |
| ---------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| `bash`           | `command`，`timeout`（秒，默认 120，最大 600） | 流式转发输出                                                   |
| `list_dir`       | `path`，默认 `.`                               | 三层以内的文件树                                               |
| `read_file`      | `path`、`offset`、`limit`                      | 带行号的文本，上限 2000 行、256 KB。二进制文件提示改用命令处理 |
| `write_file`     | `path`、`content`                              | 新建或覆盖                                                     |
| `create_sandbox` | 没有参数                                       | 沙箱创建前唯一声明的沙箱工具，见下面的「按需加载」             |

- 给模型的输出截断到约 16 KB，保留开头和结尾。界面保存的输出上限是 64 KB。
- `tool_update` 每 100 毫秒或每 4 KB 转发一次。

## 按需加载

沙箱这部分（工具定义和工作区说明）只在用得上时才进上下文。2026-11-29 用户提出：普通聊天、上传简单文本直接阅读都不需要沙箱，沙箱创建前只给模型一个「创建沙箱」的提示，不要把整个沙箱部分加进去。

每一轮按下面的规则选一种。`history` 指本次请求带的历史。

| 模式 | 什么时候                                                             | 模型看到什么                             |
| ---- | -------------------------------------------------------------------- | ---------------------------------------- |
| 完整 | 沙箱开关开着，或者 `history` 里调用过沙箱工具（含 `create_sandbox`） | 四个沙箱工具，系统提示词里带工作区说明   |
| 提示 | 其余情况                                                             | 只有 `create_sandbox` 一个工具和一句说明 |
| 无   | Docker 或镜像不可用                                                  | 沙箱相关的内容都没有                     |

- `create_sandbox` 没有参数。模型调用它时后端启动容器、把附件放进 `uploads/`，工具结果里带上工作区说明；这一轮后面的步骤和这个对话之后的轮次都是完整模式。
- 模型没创建就直接调用沙箱工具的，照常执行（用到时本来就会启动容器），同样切到完整模式。
- 沙箱开关（界面上的「运行代码」）打开时跳过提示这一步，直接是完整模式。
- 附件分两种，由后端在读到内容后判断：
  - 读得进上下文的：内容是 UTF-8 文本、没有 NUL 字节、不超过 64 KB 的文件。后端把内容直接放进这一轮的用户消息里，历史轮次里的也照放，每个请求合计不超过 192 KB。
  - 其余的（PDF、Office、压缩包等二进制文件，以及超限的文本）：消息里只写文件名，并说明要用沙箱读取。
  - 图片照旧内联给支持图片的模型。
- 沙箱不可用而请求里有读不进上下文的附件时，这一轮以 `sandbox_unavailable` 结束。
- 完整模式的系统提示词和 `create_sandbox` 的工具结果用的是同一段说明：上传的文件在 `uploads/`（只读），产出写到 `output/` 目录，并在回答里告诉用户文件名。

## 后端文件

- `sandbox/Dockerfile`、`sandbox/tools.py`。
- `server/src/sandbox/docker.ts`（执行 docker 命令）、`server/src/sandbox/manager.ts`（生命周期、回收）。
- `server/src/tools/bash.ts`、`server/src/tools/files.ts`。
- `server/src/storage/files.ts`（附件内容）、`server/src/storage/workspace.ts`。

## 前端

- 附件改走后端。`attachments.ts` 的上传改为 `PUT /api/files/:id`，`UploadTask` 去掉 `serverId`。`drafts.ts`、`DraftAttachments.tsx`、`MessageFile.tsx` 跟着改。图片在发送时仍然内联给支持图片的模型，长边上限降到 2000。
- `view.ts` 加 `command` 和 `file` 两种步骤。折叠区的标题加一种「正在运行命令」。
- `ReplyArea.tsx` 加 `CommandRow` 和 `FileRow`，用现有的 `.tool`、`.toolIcon`、`.toolBody`、`.chip` 类。命令输出默认折叠，点开后用现有的代码块样式（`.md-code-block`）显示。
- 新增 `WorkspaceFiles.tsx`，放在回答下方显示 `done.files`，样子照现有的 `FileCard`，点击下载。

## 验证

`pnpm test` 里，沙箱的路径规则和输出截断有单元测试。Docker 可用时跑一遍真实容器的集成测试：启动、执行、超时后 2 秒内杀掉进程、联网可用、闲置后停掉再启动、经 stdin 传超长命令。

浏览器里：上传 CSV，让模型统计并画图保存；命令步骤实时滚动输出；产出文件可下载；点停止后命令进程被杀；沙箱里 `pip install` 和 `curl` 直接可用；闲置容器被停掉，再用时能恢复；删除对话后容器和工作区被清掉。新加的控件和页面原有风格一致。
