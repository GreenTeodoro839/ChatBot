#!/usr/bin/env bash
# Run a command inside the Android SDK build image with the repository mounted
# at /workspace and a persistent Gradle cache volume at /root/.gradle.
#
#   ./android/docker/run.sh ./gradlew testDebugUnitTest assembleDebug
#
# The container runs as root so the existing Gradle cache volume keeps its warm
# state; generated files are handed back to the invoking host user afterwards,
# so build outputs can be cleaned from the host without sudo.
set -euo pipefail

if [ "$#" -eq 0 ]; then
    echo "usage: $0 <command> [args...]" >&2
    exit 2
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$script_dir/../.." && pwd)"

image="${CHATBOT_ANDROID_SDK_IMAGE:-chatbot-android-sdk:local}"
gradle_volume="${CHATBOT_ANDROID_GRADLE_VOLUME:-chatbot-android-gradle}"
host_uid="$(id -u)"
host_gid="$(id -g)"

tty_args=()
if [ -t 0 ] && [ -t 1 ]; then
    tty_args=(-t)
fi

exec docker run --rm -i "${tty_args[@]}" \
    --volume "$repo_root:/workspace" \
    --volume "$gradle_volume:/root/.gradle" \
    --workdir /workspace/android \
    --env GRADLE_USER_HOME=/root/.gradle \
    --env CHATBOT_HOST_UID="$host_uid" \
    --env CHATBOT_HOST_GID="$host_gid" \
    "$image" bash -c '
        set -euo pipefail
        status=0
        "$@" || status=$?
        for dir in \
            /workspace/android/app/build \
            /workspace/android/build \
            /workspace/android/.gradle \
            /workspace/android/.kotlin; do
            if [ -e "$dir" ]; then
                chown -R "$CHATBOT_HOST_UID:$CHATBOT_HOST_GID" "$dir"
            fi
        done
        exit "$status"
    ' bash "$@"
