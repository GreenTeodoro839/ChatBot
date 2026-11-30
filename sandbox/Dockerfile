# ChatBot 沙箱镜像：Python 3.13 + 常用数据处理库、Node 22、命令行工具和中文字体。
#
# 构建：pnpm sandbox:build（等价于 docker build -t chatbot-sandbox:local sandbox）。
# 也可以直接用 pnpm sandbox:pull 拉取 CI 构建好的镜像：每次推送到 main，CI 会把镜像发布到
# ghcr.io/greenteodoro839/chatbot-sandbox。改了 Dockerfile 或 tools.py 之后要用 pnpm sandbox:build 本地构建。
# 换镜像站时用构建参数：
#   --build-arg BASE_IMAGE=<python:3.13-slim 的镜像>
#   --build-arg NODE_IMAGE=<node:22-slim 的镜像>
#   --build-arg PIP_INDEX_URL=<pip 源>

ARG BASE_IMAGE=python:3.13-slim
ARG NODE_IMAGE=node:22-slim

FROM ${NODE_IMAGE} AS node

FROM ${BASE_IMAGE}

ARG PIP_INDEX_URL=https://pypi.org/simple

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONUNBUFFERED=1 \
    MPLBACKEND=Agg

# procps 提供 ps 和 kill；poppler-utils 提供 pdftotext；imagemagick 提供 convert。
# 装完顺手清掉 apt 缓存，不留编译器和头文件。
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    wget \
    git \
    jq \
    zip \
    unzip \
    poppler-utils \
    imagemagick \
    fonts-noto-cjk \
    fontconfig \
    procps \
  && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir --index-url "${PIP_INDEX_URL}" \
    numpy \
    pandas \
    openpyxl \
    matplotlib \
    pypdf \
    python-docx \
    python-pptx \
    pillow \
    requests

# Node 从官方镜像里拷过来，省得再装一遍 apt 源；npm 一起带上。
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# 命令以沙箱 uid 运行，HOME 是 /tmp/home（docker run 时设置）。matplotlib 从
# $HOME/.config/matplotlib/matplotlibrc 读配置，这里预置好中文字体和负号设置；
# 目录给其他用户可写，字体缓存在第一次画图时由沙箱 uid 写进去。
RUN mkdir -p /tmp/home/.config/matplotlib /tmp/home/.cache \
  && printf '%s\n' \
    'backend: Agg' \
    'font.family: sans-serif' \
    'font.sans-serif: Noto Sans CJK SC, Noto Sans CJK JP, DejaVu Sans' \
    'axes.unicode_minus: False' \
    > /tmp/home/.config/matplotlib/matplotlibrc \
  && chmod 0755 /tmp/home/.config /tmp/home/.config/matplotlib \
  && chmod 0644 /tmp/home/.config/matplotlib/matplotlibrc \
  && chmod 1777 /tmp/home /tmp/home/.config /tmp/home/.config/matplotlib /tmp/home/.cache

COPY tools.py /opt/chatbot/tools.py
RUN chmod 0755 /opt/chatbot/tools.py

# uploads 的挂载点先建好，否则 Docker 会在 files/ 的 bind 源里造一个 root 的 uploads 目录。
RUN mkdir -p /workspace/uploads
WORKDIR /workspace

CMD ["sleep", "infinity"]
