#!/bin/sh
set -eu

PUID=${PUID:-1000}
PGID=${PGID:-1000}
DATA_DIR=${CHATBOT_DATA_DIR:-/data}
DOCKER_SOCKET=/var/run/docker.sock

# 用 --user 启动时已经是非 root，直接运行，不再尝试 chown 或降权。
if [ "$(id -u)" -ne 0 ]; then
  exec "$@"
fi

mkdir -p "$DATA_DIR"
# 只改数据目录这一层：目录里可能已经有大量会话和工作区，递归 chown 会拖慢每次启动。
chown "$PUID:$PGID" "$DATA_DIR"

if [ -S "$DOCKER_SOCKET" ]; then
  # 后端要通过宿主机的 Docker 套接字创建沙箱容器，套接字通常属于 docker 组。
  SOCK_GID=$(stat -c '%g' "$DOCKER_SOCKET")
  exec setpriv --reuid="$PUID" --regid="$PGID" --groups="$SOCK_GID" -- "$@"
fi

exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups -- "$@"
