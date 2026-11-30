# Android SDK build environment for the ChatBot Android app.
#
# Build once (only when the SDK versions below change):
#   docker build -t chatbot-android-sdk:local android/docker
#
# Run commands through the wrapper:
#   ./android/docker/run.sh ./gradlew testDebugUnitTest assembleDebug
FROM eclipse-temurin:17-jdk-jammy

# Command-line tools 13.0 (build 13114758). Bump together with the SDK packages.
ARG ANDROID_CMDLINE_TOOLS=13114758
ARG ANDROID_SDK_ROOT=/opt/android-sdk
ARG ANDROID_PLATFORM=android-35
ARG ANDROID_BUILD_TOOLS=35.0.0

ENV ANDROID_HOME=${ANDROID_SDK_ROOT} \
    ANDROID_SDK_ROOT=${ANDROID_SDK_ROOT} \
    GRADLE_USER_HOME=/root/.gradle \
    PATH=${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin:${ANDROID_SDK_ROOT}/platform-tools:${PATH}

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p "${ANDROID_SDK_ROOT}/cmdline-tools" \
    && curl -fsSL "https://dl.google.com/android/repository/commandlinetools-linux-${ANDROID_CMDLINE_TOOLS}_latest.zip" -o /tmp/cmdline-tools.zip \
    && unzip -q /tmp/cmdline-tools.zip -d /tmp/android-cmdline-tools \
    && mv /tmp/android-cmdline-tools/cmdline-tools "${ANDROID_SDK_ROOT}/cmdline-tools/latest" \
    && rm -rf /tmp/cmdline-tools.zip /tmp/android-cmdline-tools \
    && yes | sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" --licenses > /dev/null \
    && sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" \
        "platform-tools" \
        "platforms;${ANDROID_PLATFORM}" \
        "build-tools;${ANDROID_BUILD_TOOLS}" \
    && rm -rf "${ANDROID_SDK_ROOT}/.temp"

WORKDIR /workspace

CMD ["bash"]
