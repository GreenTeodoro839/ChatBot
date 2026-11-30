#!/usr/bin/env bash
# Run a command inside the Android SDK build image with the repository mounted
# at /workspace and a persistent Gradle cache volume at /root/.gradle.
#
#   ./android/docker/run.sh ./gradlew testDebugUnitTest assembleDebug
set -euo pipefail

if [ "$#" -eq 0 ]; then
    echo "usage: $0 <command> [args...]" >&2
    exit 2
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$script_dir/../.." && pwd)"

image="${CHATBOT_ANDROID_SDK_IMAGE:-chatbot-android-sdk:local}"
gradle_volume="${CHATBOT_ANDROID_GRADLE_VOLUME:-chatbot-android-gradle}"

tty_args=()
if [ -t 0 ] && [ -t 1 ]; then
    tty_args=(-t)
fi

exec docker run --rm -i "${tty_args[@]}" \
    --volume "$repo_root:/workspace" \
    --volume "$gradle_volume:/root/.gradle" \
    --workdir /workspace/android \
    --env GRADLE_USER_HOME=/root/.gradle \
    "$image" "$@"
