# M3 沙箱和文件处理

目标：上传附件后，模型能在对话专属的沙箱里跑命令处理文件。命令和输出在界面里可见，产出的文件可以下载。

本文里的 docker 命令是设计意图，还没有在真实的 Docker 上验证过。M3 实现时逐条验证，再回来把本文定稿。

## 沙箱镜像

`sandbox/Dockerfile`，镜像名 `chatbot-sandbox:local`，用 `pnpm sandbox:build` 构建。内容：Python 3.13（numpy、pandas、openpyxl、matplotlib、pypdf、python-docx、python-pptx、pillow、requests）、Node 22、curl、wget、git、jq、zip、unzip、poppler-utils、imagemagick、中文字体（`fonts-noto-cjk`）。基础镜像和 pip 源通过构建参数换成镜像站。

## 容器

每个对话一个容器，名字是 `chatbot-sb-<会话id>`，标签 `chatbot.sandbox=1`。第一次用到沙箱工具时才启动。

```
docker run -d --name chatbot-sb-<会话id> --label chatbot.sandbox=1 --init
  --cap-drop ALL --cap-add KILL --security-opt no-new-privileges
  --memory 1g --memory-swap 1g --cpus 2 --pids-limit 256
  --tmpfs /tmp:rw,size=512m,mode=1777 --tmpfs /dev/shm:rw,size=64m
  --network none
  -v <数据目录>/workspaces/<会话id>/files:/home/agent/workspace
  -v <数据目录>/workspaces/<会话id>/uploads:/home/agent/workspace/uploads:ro
  -w /home/agent/workspace
  chatbot-sandbox:local
```

- 主进程以 root 运行 `sleep infinity`。命令以宿主机上运行后端的那个 uid 执行，这样写进工作区的文件归后端的用户所有。`HOME` 指向容器里的 `/tmp/home`。
- `CAP_KILL` 只用于一件事：超时或用户点停止时，以 root 身份执行 `pkill -KILL -U <uid>`，杀掉沙箱用户的全部进程。一个对话同一时间只跑一条命令，所以这样做不会误伤。
- 执行命令的写法是 `docker exec --user <uid>:<gid> --workdir /home/agent/workspace -e HOME=/tmp/home -e LANG=C.UTF-8 <容器名> bash -lc <命令>`。命令作为独立的参数传入，宿主机上不过 shell。stdout 和 stderr 分开读，再合并成一路输出。
- 联网：后端启动时建一个 bridge 网络 `chatbot-sandbox-net`。开关打开时执行 `docker network connect chatbot-sandbox-net <容器名>`，关闭时执行 `docker network disconnect -f`。
- 回收：闲置超过 30 分钟（可配置）的容器停掉并删除，工作区目录保留。后端启动时清掉所有带标签的残留容器。删除会话时删除容器和整个工作区目录。
- 镜像不存在或 Docker 不可用时，沙箱工具不注册，`/api/models` 里 `sandbox.available` 报 `false`，界面上给出提示。

## 宿主机和工作区之间

工作区有两个目录。`uploads/` 由宿主机写入用户上传的文件，在沙箱里只读。`files/` 沙箱可写，模型把产出放在这里。

宿主机不解析 `files/` 里的路径，所有读写都通过容器：

- 读取和下载：`docker exec <容器名> cat <路径>`，路径在容器里解析。容器没在运行时先启动；已经被回收时按同样的参数重建。
- 列出本轮产出：轮次开始时以 root 执行 `touch /tmp/.turn-start`，结束时执行 `find /home/agent/workspace -type f -newer /tmp/.turn-start`。
- `write_file`：内容经 stdin 传给容器里的 `cat > <路径>`。
- 删除工作区目录时用不跟随符号链接的递归删除。

## 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `bash` | `command`，`timeout`（秒，默认 120，最大 600） | 流式转发输出 |
| `list_dir` | `path`，默认 `.` | 三层以内的文件树 |
| `read_file` | `path`、`offset`、`limit` | 带行号的文本，上限 2000 行、256 KB。二进制文件提示改用命令处理 |
| `write_file` | `path`、`content` | 新建或覆盖 |

- 给模型的输出截断到约 16 KB，保留开头和结尾。界面保存的输出上限是 64 KB。
- `tool_update` 每 100 毫秒或每 4 KB 转发一次。
- 提示词里告诉模型：上传的文件在 `uploads/`（只读），产出写到 `output/` 目录。
- 带了非图片附件而沙箱开关没开时，这一轮自动启用沙箱。

## 后端文件

- `sandbox/Dockerfile`、`sandbox/entrypoint.sh`。
- `server/src/sandbox/docker.ts`（执行 docker 命令）、`server/src/sandbox/manager.ts`（生命周期、联网、回收）。
- `server/src/tools/bash.ts`、`server/src/tools/files.ts`。
- `server/src/storage/files.ts`（附件内容）、`server/src/storage/workspace.ts`。

## 前端

- 附件改走后端。`attachments.ts` 的上传改为 `PUT /api/files/:id`，`UploadTask` 去掉 `serverId`。`drafts.ts`、`DraftAttachments.tsx`、`MessageFile.tsx` 跟着改。图片在发送时仍然内联给支持图片的模型。
- `view.ts` 加 `command` 和 `file` 两种步骤。折叠区的标题加一种「正在运行命令」。
- `ReplyArea.tsx` 加 `CommandRow` 和 `FileRow`，用现有的 `.tool`、`.toolIcon`、`.toolBody`、`.chip` 类。命令输出默认折叠，点开后用现有的代码块样式（`.md-code-block`）显示。
- 新增 `WorkspaceFiles.tsx`，放在回答下方显示 `done.files`，样子照现有的 `FileCard`，点击下载。
- 模型菜单底部加「沙箱允许联网」开关。

## 验证

`pnpm test` 里，沙箱的路径规则和输出截断有单元测试。Docker 可用时跑一遍真实容器的集成测试：启动、执行、超时杀进程、联网开关。

浏览器里：上传 CSV，让模型统计并画图保存；命令步骤实时滚动输出；产出文件可下载；点停止后命令进程被杀；断网时 `curl` 失败，打开开关后成功；闲置容器被回收；删除对话后容器和工作区被清掉。新加的控件和页面原有风格一致。
