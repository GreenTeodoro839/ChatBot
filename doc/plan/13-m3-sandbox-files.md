# M3 沙箱和文件处理

目标：上传附件后，模型能在对话专属的沙箱里跑命令处理文件。命令和输出在界面里可见，产出的文件可以下载。

本文里的 docker 命令 2026-11-29 已在真实的 Docker（29.9.3）上逐条验证过，写的是验证后的样子，和最初的设计有出入的地方见文末的「实现后记」。下文的 `<数据目录>` 指 `data/users/<用户id>`；2026-12-04 起按登录用户分目录，没有用户时用 `default`，见 [29-multi-user.md](29-multi-user.md)。

## 沙箱镜像

`sandbox/Dockerfile`，镜像名 `chatbot-sandbox:local`，用 `pnpm sandbox:build` 构建。全量构建约一分钟，镜像 1.17 GB。内容：Python 3.13（numpy、pandas、openpyxl、matplotlib、pypdf、python-docx、python-pptx、pillow、requests）、Node 22（连同 npm，从官方的 `node:22-slim` 镜像里拷过来）、curl、wget、git、jq、zip、unzip、poppler-utils、imagemagick、中文字体（`fonts-noto-cjk`）、`fontconfig`、`procps`（`ps` 和 `kill`）。不带编译器。构建参数 `BASE_IMAGE`、`NODE_IMAGE`、`PIP_INDEX_URL` 用来换成镜像站。

**发布的镜像**（2026-11-30 起）。每次推送到 `main`，CI 用这份 Dockerfile 构建 `linux/amd64` 和 `linux/arm64` 两个平台，推到 `ghcr.io/greenteodoro839/chatbot-sandbox`。仓库里不放预先构建好的镜像，流程在 [01-architecture.md](01-architecture.md) 的「持续集成」里。

- 标签：`latest` 跟着 `main`；每个构建过的提交有 `sha-<七位哈希>`；推 git 标签时再加一个和标签同名的标签。
- 后端默认的镜像名不变，还是 `chatbot-sandbox:local`，后端不自己拉镜像。`pnpm sandbox:pull` 从 ghcr 拉 `latest` 并打上这个名字；要用固定版本就 `docker tag` 某个 `sha-` 标签，或者在配置的 `sandbox.image` 里直接写 ghcr 上的名字和标签。自己改了 Dockerfile 或 `tools.py` 时照旧 `pnpm sandbox:build`。
- 镜像里的 `tools.py` 要和后端配对。更新代码之后要重新拉镜像，否则后端等的是新的子命令，容器里跑的还是旧的。
- 镜像和 `tools.py` 一起变时，两边要在同一个提交里改。

镜像里还预置了三样东西，实测缺了都不行：

- 挂载点 `/workspace/uploads`。Docker 会把缺失的挂载目标建在 `files/` 的源目录里，属于 root，沙箱用户删不掉。
- `/tmp/home/.config/matplotlib/matplotlibrc`：中文字体排在最前，负号用普通字符，后端是 Agg。画图的中文标题开箱就能显示。
- `/tmp/home` 和它下面的配置、缓存目录对沙箱用户可写，`pip install --user` 和 matplotlib 的字体缓存才用得了。

镜像里带一个小工具 `sandbox/tools.py`，只用标准库，装在 `/opt/chatbot/tools.py`。它有四个子命令：

- `cat --path P`：原样输出文件内容。
- `read --path P`，可以带 `--offset`、`--limit`：从第 `offset` 行起（从 1 数）最多 `limit` 行（默认 2000），最多 1 MB。
- `write --path P`：内容从 stdin 读，新建或覆盖，父目录不存在时一并创建。
- `list`，可以带 `--path`、`--depth`、`--since`：输出一个 JSON 数组，每项是 `{ path, size, mtime }`，只列普通文件，按路径排序。`path` 是文件时只列它自己；是目录时列它下面 `depth` 层（默认 3）。给了 `--since` 就不限层数，只列这之后修改过的文件，并且不列 `uploads/` 下的。

路径都在容器里解析：相对路径按 `/workspace` 算，写成 `/workspace/...` 的也认，别的绝对路径当成相对路径，`..` 不能越过根目录。参数一律写成 `--path=值`，以 `-` 开头的路径不会被当成选项。退出码是 0 成功、2 用法错误、3 不存在、4 没有权限（包括往只读的 `uploads/` 里写）、1 其他，出错时 stderr 只写一行。名字不是合法 UTF-8 的文件（比如中文 Windows 上打的压缩包解出来的）列不出来，其余的照常列。

## 容器

每个对话一个容器，标签 `chatbot.sandbox=1`。2026-12-04 起名字是 `chatbot-sb-<用户id>-<会话id>`，没有用户时是 `chatbot-sb-default-<会话id>`，见 [29-multi-user.md](29-multi-user.md)；下面的命令跟着换了名字，其余仍是 2026-11-29 验证时的写法。提示模式下第一次用到沙箱工具（含 `create_sandbox`）时才启动；完整模式下容器本来就在运行，每轮调模型之前先确认一次并同步附件。

```
docker run -d --init --name chatbot-sb-<用户id>-<会话id>
  --label chatbot.sandbox=1
  --cap-drop ALL --security-opt no-new-privileges
  --pids-limit 1024
  --network chatbot-sandbox-net
  --env HOME=/tmp/home --env LANG=C.UTF-8
  --env PYTHONUNBUFFERED=1 --env MPLBACKEND=Agg
  --workdir /workspace
  --mount type=bind,src=<数据目录>/workspaces/<会话id>/files,dst=/workspace
  --mount type=bind,src=<数据目录>/workspaces/<会话id>/uploads,dst=/workspace/uploads,readonly
  --log-driver none
  chatbot-sandbox:local sleep infinity
```

- 主进程以 root 运行 `sleep infinity`，但没有任何能力。命令以宿主机上运行后端的那个 uid 执行，写进工作区的文件归后端的用户所有。
- 执行命令：命令内容经 stdin 传进去，避免超长命令撞上参数长度上限。写法是 `docker exec -i --user <uid>:<gid> --workdir /workspace <容器名> /bin/bash --noprofile --norc -s`。Node 里用 `spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })`，不加 `-t`，stdout 和 stderr 分开读，退出码取 `close` 事件的值。
- 超时或用户点停止：以沙箱用户的身份在容器里执行 `kill -KILL -- -1`，杀掉这个用户的全部进程。同一个 uid 之间发信号不需要任何能力。PID 1 是 root 的 docker-init，不受影响。
- 联网：后端启动时检查 bridge 网络 `chatbot-sandbox-net`，不存在才建（`docker network create` 重复执行会报错）。容器直接接在里面。开箱就能上网，也能访问局域网。没有联网开关。
- 资源上限：内存和 CPU 默认不限，进程数上限 1024。配置里可以给内存和 CPU 设上限。Docker 默认让容器另外用等量的 swap，所以实际能占的内存是上限的两倍。
- 闲置：超过 30 分钟（可配置）没用的容器执行 `docker stop`，不删除，下次用时 `docker start`。这样沙箱里 `pip install` 装的东西在闲置之后还在。
- 闲置时间只在对话空闲时计。一轮生成进行中（模型在思考、在调用任何工具、在读写沙箱）暂停计时，结束后接着计，所以回收不会撞上进行中的一轮。回收之后，这个对话的下一轮回到提示模式，见 [18-on-demand-loading.md](18-on-demand-loading.md)。
- 每次操作前先 `docker inspect`：容器不存在就创建，停了就先 `docker start`。对停着的容器直接 `docker exec` 会报错。
- 后台进程：命令留下后台进程、占着 stdout 不放时，`docker exec` 在主进程退出后约 2 秒就返回，不会等到后台进程结束。
- 后端启动时：对所有正在运行的、带标签的容器执行 `docker stop`，清掉上次留下的进程。容器和工作区都保留。
- 删除会话：先 `docker rm -f`，再删工作区目录。挂载中的目录直接删会删不干净。
- Docker 不可用或镜像不存在：这一轮是「无」模式，不声明沙箱工具，系统提示词里写明原因，由模型转告用户；请求里有读不进上下文的附件时，这一轮以 `sandbox_unavailable` 结束。不在运行时自动构建镜像。可用性在后端启动时查一次并缓存；上次的结果是不可用时，每次聊天请求都重新查，所以镜像构建好之后不用重启后端。`GET /api/models` 不带沙箱可用性。

## 宿主机和工作区之间

工作区有两个目录。`uploads/` 由宿主机写入用户上传的文件，在沙箱里只读，图片附件放在它下面的 `image/` 里。`files/` 沙箱可写，模型把产出放在这里。

创建容器之前，后端先把 `files/`、`files/output/` 和 `uploads/` 建好（权限 0755）。Docker 会把缺失的挂载源目录建成 root 的，沙箱用户就写不进去。`output/` 预先建好，模型照提示往 `output/` 写文件时不用先建目录。

附件用硬链接放进 `uploads/`，图片放进 `uploads/image/`，跨文件系统时退回复制。原件不会被原地改写：沙箱里对 `uploads/` 的任何写都失败；在工作区里给上传文件建硬链接再改也不行，`link(2)` 不允许跨挂载点建链接；后端重新保存同一个文件 id 时写临时文件再改名，旧的硬链接留着旧内容。名字照 dsh 的做法清洗：只留文件名部分，去掉控制字符，`< > : " | ? *` 换成下划线，最长 200 字节并保留扩展名。清洗后同名的不同附件互不覆盖：第一个保留原名，后面的在扩展名前加 `-2`、`-3`，加了后缀仍然在上限之内；同一个文件 id 总是同一个路径。浏览器给粘贴的图片都起名 `image.png`，一个对话里贴两张时靠这条规则区分。图片和其余文件各自计数。

宿主机不解析 `files/` 里的路径，所有读写都通过容器里的 `tools.py`：

- 读取和下载：先用 `list --path <路径>` 确认文件存在，再执行 `docker exec <容器名> /opt/chatbot/tools.py cat --path <路径>`，输出直接接到 HTTP 响应上。容器没在运行时先 `docker start`。工作区目录本身不存在时直接回 404，不碰 Docker。
- 下载响应的 `Content-Type` 按扩展名从白名单里取，不看文件内容。响应带 `Content-Security-Policy: sandbox`，这样模型生成的 HTML 或 SVG 在本站的域名下打开时跑不了脚本。图片和 PDF 直接显示，其余作为附件下载。
- `read_file`、`write_file`、`list_dir` 也走 `tools.py`。
- 列出本轮产出：轮次开始时记下时间。这一轮跑过沙箱工具时，结束时执行 `tools.py list --since <时间>`，最多列 200 个，跳过 `.git`、`.venv`、`node_modules`、`__pycache__` 这类目录。
- 删除工作区目录用不跟随符号链接的递归删除，沙箱里造出来的符号链接不会把宿主机的别的目录带走。删除的函数在 `storage/workspace.ts` 里，M4 的 `DELETE /api/sessions/:id` 会调用它；M3 还没有这个接口，所以只有单元测试。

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
- bash 给模型的结果是输出加一行结尾标记，写法照 dsh：退出码不是 0 是 `[exit code: N]`，超时是 `[timed out after Nms]`，没有输出时是 `(no output)`。输出太长时保留开头和结尾，并用一行说明写明总共多少字节。
- `read_file` 的格式也照 dsh：`<path>`、`<type>`、`<content>` 的信封，每行 `行号: 内容`，结尾一行说明是到文件末尾了、还是用 `offset=` 接着读。单行超过 2000 个字符会截断。
- `list_dir` 返回缩进的目录树。`write_file` 返回一行确认，写了哪个路径、多少字节。
- `create_sandbox` 返回工作区说明（和完整模式的系统提示词是同一段，原文见 [18-on-demand-loading.md](18-on-demand-loading.md)），加上 `uploads/` 里现有文件的名单，图片在名单里写成 `image/<名字>`。

## 按需加载

沙箱的工具定义和工作区说明只在用得上时才进上下文：创建前只给模型一个 `create_sandbox` 和一句说明，简单文本附件由后端直接读进上下文。规则、提示词和实测结果见 [18-on-demand-loading.md](18-on-demand-loading.md)。

## 后端文件

- `sandbox/Dockerfile`、`sandbox/tools.py`。
- `server/src/sandbox/types.ts`（接口和 `SandboxError`）、`docker.ts`（执行 docker 命令）、`manager.ts`（生命周期、回收）。
- `server/src/tools/bash.ts`、`server/src/tools/files.ts`（四个工具加 `create_sandbox`）、`server/src/tools/sandbox.ts`（两种模式的提示词、输出截断、错误结果）。
- `server/src/storage/files.ts`（附件内容，存在 `<数据目录>/files/<id>/`）、`server/src/storage/workspace.ts`（把附件放进 `uploads/`、删除工作区）。
- `server/src/http/app.ts` 加三个接口，`server/src/chat/context.ts` 负责选模式、内联文本附件，`server/src/chat/loop.ts` 负责按需声明工具和转发输出。
- 配置加一节 `sandbox:`：`image`、`memoryMb`、`cpus`、`pidsLimit`、`idleMs`。

## 前端

- 附件改走后端。`attachments.ts` 的上传改为 `PUT /api/files/:id`，附件的本地 id 就是后端的文件 id，`UploadTask` 去掉 `serverId`，同时最多传 3 个。图片在上传前把长边缩到 2000 以内。原来只为 DeepSeek 的 Files API 存在的代码（上传用途、配额提示）删掉。
- M3 在「智能搜索」旁边加过一个「运行代码」开关，打开时直接是完整模式。2026-11-29 去掉了，输入框下面那一排回到模型、深度思考、智能搜索三项，见实现后记。
- 回答上多了 `files`（`done.files`）。`reply.ts` 把 `tool_update` 追加到工具块的 `output` 上，攒到 64 KB 就不再追加，`tool_end` 的 `output` 整体替换。
- `view.ts` 加 `command`（`bash`）、`file`（`list_dir`、`read_file`、`write_file`）和 `sandbox`（`create_sandbox`）三种步骤。折叠区的标题加一种「正在运行命令」。
- `ReplyArea.tsx` 加 `CommandRow`、`FileRow` 和 `SandboxRow`，复用现有的工具行（`.tool`、`.toolIcon`、`.toolBody`、`.chip`），图标加在 `icons.tsx` 里。命令行把完整命令压成一行：换行连同两侧缩进合成一个空格，制表符换成空格，放不下时用省略号截断；命令有换行或有输出时可展开，默认折叠；展开后先按原文显示完整命令，再显示输出，都用现有的代码块样式（`.md-code-block`）。运行中有转圈标记，结束后显示用时，退出码不是 0 时用错误色显示，超时显示「已超时」。输出流式时跟着滚到底，用户往上翻就停。
- 未开启深度思考时，回答里有两个或以上的常驻工具步骤（搜索、浏览、查找、命令、文件、创建沙箱）就显示折叠标题：运行中显示步骤状态或「正在处理」，结束后显示「已完成」，被停止时显示「已停止」；只有一个工具步骤时不显示标题，步骤直接列出。深度思考开启时的标题不变。
- 有正文的回答结束后，折叠区域默认折叠；生成中的回答，以及没有正文就结束的（被停止或出错）保持展开；点击标题后的选择优先于默认。这是用户试过 chat-demo 和 DeepSeek 官网后要求的，与 chat-demo 不同。
- 新增 `WorkspaceFiles.tsx`，放在回答下方，用现有的 `FileCard` 显示 `done.files`，点击打开 `/api/workspaces/<会话id>/file?path=`。
- 图片附件点击后在页内预览：遮罩上居中显示原图，点遮罩、按 Esc 或右上角关闭按钮关闭，焦点回到缩略图。已发送的消息和输入框里的草稿都一样。PDF 仍然在新标签页打开，其余文件仍然下载。预览在 `src/components/files/ImagePreview.tsx`，用 `openImagePreview(url, alt, trigger)` 打开，宿主挂在 `main.tsx`；遮罩沿用 `Modal.module.css` 的背景浓度和模糊。无障碍名称「图片预览」加到 `zh.ts` 和 `en.ts`。1280 和 375 像素、深浅两套主题都在浏览器里试过。
- 回答里的工作区图片直接显示，点击也走上面的预览。地址是 `/workspace/<路径>` 或相对工作区根目录的路径时，从 `GET /api/workspaces/<会话id>/file` 加载；别的地址保持原来的链接。工作区里的其他文件写成 `[说明](</workspace/路径>)` 时显示成可下载的行内文件小卡片，点一下下载，PDF 也一样；链接没有文字时用文件名。生成过程中先显示链接文字，这一段正文生成完再换成图片或卡片。规则和实测见 [18-on-demand-loading.md](18-on-demand-loading.md) 的「回答里的图片和文件」。
- 导出历史时，沙箱工具的步骤不导出，正文照常导出。DeepSeek 的归档格式里没有对应的块。

## 验证

2026-11-29 做过的验证：

- 单元测试（不需要 Docker）：`tools.py` 的路径规则和四个子命令、会话 id 和文件 id 的规则、文件名清洗、输出截断（给模型的 16 KB 和给界面的 64 KB）、`read_file` 的格式、文本附件的内联规则和三种模式的选择、声明给模型的工具集合、`tool_update` 的节流、三个接口。
- 真实 Docker 的集成测试（Docker 或镜像不可用时跳过，整个套件 10 秒左右）：启动时建网络、停掉上次留下的容器；执行命令并流式返回输出；超时和中止都在 1 秒内杀掉进程；联网和 `pip install --user`；闲置后停掉再自动启动，装过的包还在；`uploads` 只读；宿主机上的文件属于后端用户；删除。另有一个走 HTTP 接口的端到端测试：上传附件后发起对话，请求里只声明了 `create_sandbox`、文本附件已经内联；模型创建沙箱、执行命令后 `done.files` 列出产出，能下载；容器里读得到 `uploads/` 里的附件；点停止后进程消失。
- 回收相关的测试：闲置时间调短后，一轮生成进行中容器不被停掉、结束后接着计；命令运行超过闲置时间不被停；`docker stop` 进行中来了新操作，它等停完再启动容器并成功；一轮被上游拖住超过闲置时间，容器保持运行；回收之后的下一轮只声明 `create_sandbox`、不启动容器，再调 `create_sandbox` 时结果带着「之前创建的」和 `output/` 的文件名；开关打开而容器停着时直接启动；取消一个 16 MB 的下载后服务照常响应。把修复去掉再跑同一个测试，进程以 `ERR_INVALID_STATE` 崩溃，说明这个测试确实能抓住它。
- 浏览器里对着真实接口（`deepseek-flash`）：
  - 普通聊天和只带简单文本附件的提问，模型不创建沙箱；要求统计和画图时创建，产出 3 个可下载的文件。
  - PDF 附件：创建沙箱后用 `pdftotext` 读出来。PNG 附件：图片直接内联给模型，描述准确。
  - 命令输出在界面上逐秒增长并跟着滚到底；点停止后容器里没有残留进程，命令行显示「已停止」，刷新后不变。
  - `pip install --user` 和 `curl` 不需要任何开关。容器被手动停掉后，下一句消息自动把它启动，之前装的包还能导入。
  - 下载的响应头正确，不存在的路径返回 404。退出码不是 0 时显示「退出码 N」，超时显示「已超时」。
  - 后端重启时把正在运行的容器停掉，这个对话的下一条消息再把它启动。
  - 深浅两套主题下新控件和原界面风格一致；375 像素宽度下没有横向滚动。

闲置回收按真实的 30 分钟实测过两次，旧代码和新代码各一次，走 HTTP 接口和真实模型，计时不缩短：

- 这一轮结束到容器停掉，Docker 记录的时间是 30 分 0.03 秒，多出来的几十毫秒是 `docker stop` 自己的耗时。
- 停掉之后工作区里的文件和 `pip install --user` 装的包都还在。
- 新代码上，回收之后先发一句不需要沙箱的话，模型不调用工具，容器保持停止；再让它跑代码，它先调 `create_sandbox`，收到的结果以「沙箱是之前创建的，现在已启动，里面的文件都还在。output/ 里已有：note.txt。」结尾，然后两条命令的输出都正确。
- 让模型改上传的文件，取回来的文件和上传时的 SHA-256 一致。

[20-verification.md](20-verification.md) 的第 8、9、10 条已在浏览器里走通，第 13 条要等 M4 的删除接口。30 分钟的实测没有在浏览器里做。

## 实现后记

2026-11-29 完成。计划里没写细、实现时定下来的几点：

- **按需加载**是做 M3 的当天用户提出来的，规则和提示词的取舍见 [18-on-demand-loading.md](18-on-demand-loading.md)。
- **照搬 dsh 的部分**：bash 结果结尾的标记、`read_file` 的信封格式和三种结尾提示、文件名清洗、不支持图片的模型用的占位句、前端命令行「一行标题加可展开输出」的结构。**和 dsh 不同的部分**：dsh 从不把附件内容放进请求，每个文件换成一句「已存到某路径，自己去读」；这里按用户的要求把简单文本直接读进上下文。dsh 的输出截断只留尾部，外加一个完整的输出文件；这里留头尾。dsh 没有 `list_dir`，也没有「一个工具解锁一组工具」的机制，最接近的是 skill 的「常驻目录加一个加载工具」，这两处是自己写的。dsh 的隔离是给每条命令套一层内核包装，不是容器，计划里已经定了不用它。
- **Docker 上和设计不同的地方**，都已写回上面的章节：`docker network create` 不幂等，先 inspect；镜像里要预先建好 `uploads` 的挂载点，否则 Docker 在 `files/` 里造一个 root 的目录；matplotlib 和 `pip install --user` 都要 `$HOME` 可写；后台进程占着 stdout 时 `docker exec` 多等约 2 秒；内存上限连等量的 swap 一起算。
- **工作区里预先建好 `output/`**。不建的话，模型照提示往 `output/` 写文件会先失败一次。
- **没有回答的轮次**。历史里被中止或出错、一个字都没输出的轮次，原来是一条悬空的请求，模型会在下一轮把它重做一遍（停掉 `sleep 60` 之后，下一句话它先把 `sleep 60` 跑了）。现在这类用户消息后面加一行说明。这是 M1 起就有的行为，不是 M3 引入的。
- **工具输出不再被截到 500 字符**。M2 里给错误消息用的截断被接到了工具输出的 `redact` 上，单元测试看不出来，真实模型跑长输出时才暴露。
- **删除会话的接口**留到 M4。清理容器和工作区的函数（`storage/workspace.ts` 的 `removeSessionWorkspace`）已经有了，有测试，但 M3 没有接口调用它。
- **导出历史**时丢掉沙箱工具的步骤，正文照常导出。
- **闲置回收的边界**。回收只在对话空闲时发生：一轮生成进行中（模型在思考、调用任何工具、读写沙箱）闲置计时暂停，结束后接着计。闲置计时到点时正好来了新的操作，新的操作会等这次 `docker stop` 结束再把容器启动，不会撞上正在停下的容器。回收之后这个对话回到提示模式，`create_sandbox` 的结果里说明沙箱是新建的还是恢复的，见 [18-on-demand-loading.md](18-on-demand-loading.md)。
- **上传的原件改不了**。调查子代理从容器里试过直接写、删、改权限，经符号链接写，在工作区里建硬链接再改，重新挂载和用户命名空间，root 身份写，都失败，原件的 inode、大小、内容没变。`link(2)` 不允许跨挂载点建硬链接，这是文档写明的规则，不是这个内核的偶然。后端保存附件改成写临时文件再改名，同一个文件 id 重新上传时产生新的文件，已经放进沙箱的硬链接留着旧内容。
- **取消下载曾让后端崩溃**。下载进行中客户端取消，流关闭之后还有数据往里写，抛出未捕获的异常，整个进程退出，所有进行中的对话一起中断。现在取消之后不再写流。这个问题和回收无关，是调查回收时顺带发现的。
- **下载的 `Content-Type`** 只认图片和 PDF，其余（包括 CSV 和纯文本）都是 `application/octet-stream` 加附件下载，由浏览器按文件名的扩展名处理。
- **图片也放进工作区**（2026-11-29，用户的要求）。M3 只把图片内联给模型，模型要用代码处理图片时找不到文件。现在图片照样内联，同时放进 `uploads/image/`，提示词里告诉模型这些就是已经加载进上下文的图片。dsh 不把图片放进工作区，只在每张图片旁放一句说明；这里照搬了这一句，完整模式下每张内联的图片旁边写明它在 `uploads/` 里的路径。照搬的那一句实测不够，改过一次，经过见 [18-on-demand-loading.md](18-on-demand-loading.md) 的「图片的两头」。
- **去掉了「运行代码」开关**（2026-11-29，用户认为没必要）。开关原本管两件事：手动进入完整模式，不可用时在按钮上提示原因。现在完整模式只能由模型的 `create_sandbox` 进入；不可用时系统提示词里写明原因，由模型转告用户。请求里的 `tools.sandbox`、回答上的 `sandbox`、`/api/models` 的 `sandbox` 和前端的本机设置一并删掉。原来靠开关进入完整模式的测试，改成让模型先调一次 `create_sandbox`。重测的结果见 [18-on-demand-loading.md](18-on-demand-loading.md) 的「去掉开关之后」。
- **容器里的工作目录改成 `/workspace`**（2026-11-29，用户的决定：顺应大多数模型的习惯）。M3 定的是 `/home/agent/workspace`，工作区说明里又没写当前目录，模型会猜成 `/workspace`，第一条命令失败一次再自己改正。现在镜像、挂载点和 `tools.py` 都用 `/workspace`，宿主机上的目录不变。改了 Dockerfile，要重新 `pnpm sandbox:build`；在这之前建的容器挂载点还是旧路径，后端不会替它迁移，删掉那个对话（会连容器一起删）就好。
