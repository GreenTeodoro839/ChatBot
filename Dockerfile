# ChatBot 应用镜像：前端和管理后台的构建产物、Node 后端，以及供沙箱使用的 Docker CLI。
#
# 构建：pnpm docker:build（等价于 docker build -t chatbot:local .）。
# 运行：在 deploy/ 下执行 docker compose up -d，或者参考 deploy/ 里的模板。
# 换镜像站时用构建参数：
#   --build-arg NODE_IMAGE=<node:26-slim 的镜像>
#   --build-arg DOCKER_CLI_IMAGE=<docker:29-cli 的镜像>
#   --build-arg PNPM_VERSION=12

ARG NODE_IMAGE=node:26-slim
ARG DOCKER_CLI_IMAGE=docker:29-cli
ARG PNPM_VERSION=12

FROM ${DOCKER_CLI_IMAGE} AS docker-cli

FROM ${NODE_IMAGE} AS builder

ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}"

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json server/package.json
RUN pnpm install --frozen-lockfile

COPY src ./src
COPY admin ./admin
COPY shared ./shared
COPY rspack.config.ts tsconfig.json LICENSE ./
RUN pnpm build

FROM ${NODE_IMAGE} AS server-deps

ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}"

WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json server/package.json
# deploy 只在 /build/server 里看到 package.json，产出一份自包含的 node_modules；
# 运行时只拷 /prod/node_modules，里面没有指向构建目录的软链接。
RUN pnpm --filter chatbot-server --prod deploy --legacy /prod

FROM ${NODE_IMAGE} AS runtime

WORKDIR /app
# HOME 指向可写目录：容器以 PUID 降权运行后，Docker CLI 会读 $HOME/.docker/config.json，
# 指向 /root 时会每次打印 permission denied。
ENV HOME=/tmp \
    NODE_ENV=production \
    CHATBOT_LISTEN=0.0.0.0:8790 \
    CHATBOT_DATA_DIR=/data \
    CHATBOT_STATIC_DIR=/app/dist \
    CHATBOT_SANDBOX_IMAGE=ghcr.io/greenteodoro839/chatbot-sandbox:latest \
    PUID=1000 \
    PGID=1000

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY package.json pnpm-workspace.yaml ./
COPY shared ./shared
COPY server/package.json ./server/package.json
COPY server/src ./server/src
COPY --from=builder /app/dist ./dist
COPY --from=server-deps /prod/node_modules ./server/node_modules
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh

EXPOSE 8790
VOLUME ["/data"]

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server/src/main.ts"]
