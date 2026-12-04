# Docker 部署与环境变量启动

2026-12-04 加了根目录的应用镜像、`deploy/` 下的 Compose 和 Caddy 模板，CI 同时发布应用镜像和沙箱镜像。环境变量分层启动在 2026-12-03 完成。README 的快速开始因此分成 A（Docker Compose）和 B（从源码运行）。

## 启动配置怎么选

入口是 `server/src/config.ts` 的 `loadStartupConfig`，分两种：

1. **显式配置文件**：命令行 `--config <路径>` 优先，其次是 `CHATBOT_CONFIG`。文件必须存在，YAML 里的相对路径按文件所在目录解析。这一支里 `CHATBOT_LISTEN`、`CHATBOT_DATA_DIR`、`CHATBOT_STATIC_DIR`、`CHATBOT_SANDBOX_IMAGE` 都不生效，只有 `CHATBOT_HOST_DATA_DIR` 仍然读取。
2. **默认启动**：没有显式指定时看环境变量，再落到默认值。

| 环境变量                                 | 默认值                  | 作用                                                                                     |
| ---------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------- |
| `CHATBOT_LISTEN`                         | `127.0.0.1:8790`        | 「主机:端口」；覆盖 YAML 的 `listen`                                                     |
| `CHATBOT_DATA_DIR`                       | `server/data`           | 运行数据目录；覆盖 YAML 的 `dataDir`                                                     |
| `CHATBOT_STATIC_DIR`                     | 仓库的 `dist/`          | 前端构建产物；空字符串表示不提供静态文件；覆盖 YAML 的 `staticDir`                       |
| `CHATBOT_SANDBOX_IMAGE`                  | `chatbot-sandbox:local` | 只补 YAML 没写 `sandbox.image` 时的默认值，YAML 写了以 YAML 为准                         |
| `CHATBOT_HOST_DATA_DIR`                  | 无                      | 宿主机看到的数据目录绝对路径，给沙箱 bind mount 用；容器里运行时需要（Compose 有默认值） |
| `ADMIN_PASSWORD` / `ADMIN_PASSWORD_FILE` | 无                      | 管理后台口令，不属于 YAML；前者优先                                                      |

- `CHATBOT_LISTEN`、`CHATBOT_DATA_DIR`、`CHATBOT_STATIC_DIR` 一旦设置就覆盖 YAML 同名项；`CHATBOT_SANDBOX_IMAGE` 只作为兜底默认值。
- 配置文件的选择：没有 `CHATBOT_DATA_DIR` 且存在 `server/config.local.yaml` 时用这份（老的本机开发方式）；否则用 `<dataDir>/config.yaml`。文件存在就读取；不存在就以空配置启动，不报错。
- 空配置的默认值：没有登录用户、没有供应商和联网，自动记忆和自动标题关闭，读网页后端为 `deepseek`，沙箱镜像按 `CHATBOT_SANDBOX_IMAGE`，进程上限 1024，闲置 30 分钟。登录用户不在 YAML 里，启动后在「安全」页添加；配置里留着 `auth` 会启动失败，见 [29-multi-user.md](29-multi-user.md)。
- 零文件启动时日志会打印管理后台地址；没有管理员口令时还会打印「首次访问管理后台请设置管理员密码」。在 `/admin` 保存后写回启动时选中的配置文件；运行中的快照按 [28-admin-panel.md](28-admin-panel.md) 换掉，不用重启。
- 管理后台口令：`ADMIN_PASSWORD` 非空时优先，否则读 `ADMIN_PASSWORD_FILE`；文件读不到或为空时启动报 `ConfigError`。都没有时等待首次访问 `/admin` 设置，scrypt 哈希存 `<dataDir>/admin.json`（权限 0600）。

## 应用镜像

根目录的 `Dockerfile` 是多阶段构建：

- 构建阶段用 `node:26-slim`，装 `pnpm@12`，`pnpm install --frozen-lockfile` 后跑 `pnpm build`，一起构建聊天前端和 `dist/admin`。
- 依赖阶段跑 `pnpm --filter chatbot-server --prod deploy --legacy /prod`，产出自包含的 `server/node_modules`。
- 运行阶段基于 `node:26-slim`，从 `docker:29-cli` 拷入 Docker CLI，带 `/app/server/src`、`/app/shared`、`/app/dist` 和生产依赖。
- 镜像默认值：`CHATBOT_LISTEN=0.0.0.0:8790`、`CHATBOT_DATA_DIR=/data`、`CHATBOT_STATIC_DIR=/app/dist`、`CHATBOT_SANDBOX_IMAGE=ghcr.io/greenteodoro839/chatbot-sandbox:latest`、`PUID=1000`、`PGID=1000`、`HOME=/tmp`、`NODE_ENV=production`。`EXPOSE 8790`，`VOLUME /data`。
- 构建参数：`NODE_IMAGE`（默认 `node:26-slim`）、`DOCKER_CLI_IMAGE`（默认 `docker:29-cli`）、`PNPM_VERSION`（默认 12）。`pnpm docker:build` 构建成 `chatbot:local`。

`deploy/docker-entrypoint.sh`：

- `PUID` / `PGID` 默认 1000。容器以 root 启动时只 chown 数据目录这一层，不递归。
- 后端通过宿主机的 Docker 套接字创建沙箱容器。入口脚本发现 `/var/run/docker.sock` 时用 `stat` 取它的组，`setpriv` 以 `PUID:PGID` 加这个附加组运行；没有套接字时清空附加组。
- 已经用 `--user` 以非 root 启动时直接 exec，不再 chown 或降权。
- 工作区 bind mount 的源路径来自 `CHATBOT_HOST_DATA_DIR`。它必须是宿主机看到的绝对路径：容器内的 `/data` 对宿主机没有意义。Compose 默认用执行时的 `$PWD/data`。

## Compose 模板

`deploy/docker-compose.yml`：

- 服务名 `chatbot`，镜像 `ghcr.io/greenteodoro839/chatbot:latest`，`restart: unless-stopped`，端口 `${PORT:-8790}:8790`。
- 环境变量：`ADMIN_PASSWORD`、`CHATBOT_HOST_DATA_DIR: ${HOST_DATA_DIR:-${PWD}/data}`、`PUID`、`PGID`。
- 卷：`${HOST_DATA_DIR:-${PWD}/data}:/data` 和 `/var/run/docker.sock:/var/run/docker.sock`。
- 本地改代码时取消 `# build: ..`，从仓库根目录构建。

`deploy/.env.example`：`ADMIN_PASSWORD` 留空则首次打开 `/admin` 时设置；`HOST_DATA_DIR` 留空用 `$PWD/data`，用绝对路径更稳；`PORT` 默认 8790；`PUID` / `PGID` 默认 1000。`.env` 可选，不复制也能 `docker compose up -d`。

`deploy/Caddyfile.example`：自动 HTTPS，`encode zstd gzip`，`request_body { max_size 64MB }`，`reverse_proxy ... { flush_interval -1 }` 关掉缓冲，SSE 才能立即转发；Caddy 默认带 `Host` 和 `X-Forwarded-Proto`。

## CI 的两个镜像

`.github/workflows/ci.yml` 的 `check` 通过后，两个发布任务并行：

- `image`：从 `sandbox/Dockerfile` 构建 `ghcr.io/<owner>/chatbot-sandbox`。
- `app-image`：从根目录 `Dockerfile` 构建 `ghcr.io/<owner>/chatbot`。
- 都是 `linux/amd64` 和 `linux/arm64`；标签一致：推送 `main` 时 `latest`，每次发布 `sha-<七位提交>`，推 `v*` git 标签时再加同名标签。PR 不发布。owner 取 `github.repository_owner` 并转小写。
- 两个任务都用 `GITHUB_TOKEN` 登录 ghcr，`packages: write` 只给这两个任务；缓存用 `type=gha`。

## 检查配置

`pnpm config:check` 走同一个 `loadStartupConfig`：打印配置文件路径和是否存在、环境变量覆盖、监听地址、数据目录、静态目录、登录用户数（从 `users.json` 读，见 [29-multi-user.md](29-multi-user.md)）、供应商和模型（密钥只显示「已配置 / 未配置」）、搜索和读网页、自动标题和自动记忆、沙箱参数。合法退出 0，`ConfigError` 退出 1；任何情况下不输出密钥和口令。需要指定配置时用 `node server/src/cli/config-check.ts --config <路径>`。

## 验证

`server/test/runtime.test.ts` 覆盖：零文件启动、环境变量覆盖、`CHATBOT_STATIC_DIR` 为空、`CHATBOT_SANDBOX_IMAGE` 只在 YAML 没写时生效、显式配置不吃其他环境变量、`config:check` 的退出码和不打印密钥。`server/test/admin.test.ts` 覆盖后台把配置写到 `<dataDir>/config.yaml` 且权限 0600。

部署验证时，按 README 的两种快速开始各走一遍：Compose 下 `docker compose up -d` 后打开 `/admin` 完成配置；源码下 `pnpm start` 后同样能零文件启动。`docker compose config` 能展开 `${HOST_DATA_DIR:-${PWD}/data}`。
