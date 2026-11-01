# 可选的 Android CI 构建镜像（供 app:verify 使用）。
#
# 现状：本项目没有可用的镜像仓库——GitLab 未启用 Container Registry
# （/<项目>/container_registry 返回 404，主机上的 /v2/ 是依赖代理），
# 因此拿不到 image@sha256 引用。app:verify 默认改走 ci/install-android-toolchain.sh
# 在 job 内按固定版本安装工具链。这个 Dockerfile 保留给「将来有 registry 时」用：
# 构建一次、打上不可变摘要，比每次现场装 1.6GB 更省时间。
#
# 版本与 CI 安装脚本、app/android/build.gradle 的 ext 块、README 的 S2 基线一致：
#   JDK 17 / platform 37（android-37.0）/ build-tools 37.0.0 与 36.0.0 /
#   NDK 27.1.12297006 / CMake 3.22.1
# build-tools 36.0.0 不能省：它是 AGP 9.2 的默认值，library 模块会用到，
# 缺了会让 AGP 在构建中途联网补装，无外网的 runner 直接失败。
#
# 构建与发布（由有 registry 写权限的人执行）：
#   docker build -f ci/android-builder.Dockerfile -t <registry>/campus-ledger/android-builder:jdk17-sdk37 .
#   docker push <registry>/campus-ledger/android-builder:jdk17-sdk37
#   docker inspect --format='{{index .RepoDigests 0}}' <registry>/campus-ledger/android-builder:jdk17-sdk37
# 然后把 RepoDigest（image@sha256:...）配到项目 CI/CD Variable `ANDROID_BUILDER_IMAGE`。

FROM node:22.23.4-bookworm

ARG CMDLINE_TOOLS_VERSION=16111833
ARG CMDLINE_TOOLS_SHA1=e025545c62a8e64c7559119566a569fb1dec5f60

ENV JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    DEBIAN_FRONTEND=noninteractive

ENV PATH=${JAVA_HOME}/bin:${ANDROID_HOME}/platform-tools:${ANDROID_HOME}/cmdline-tools/latest/bin:${PATH}

# Node 基线固定 22.23.4（与 .nvmrc、engines 一致），JDK 固定 17。
RUN apt-get update \
 && apt-get install -y --no-install-recommends openjdk-17-jdk-headless unzip curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && java -version

# sdkmanager 必须放在 cmdline-tools/latest，否则它找不到自己的根目录。
RUN mkdir -p "${ANDROID_HOME}/cmdline-tools" \
 && curl -fsSL -o /tmp/cmdline-tools.zip \
      "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip" \
 && echo "${CMDLINE_TOOLS_SHA1}  /tmp/cmdline-tools.zip" | sha1sum --check --status \
 && unzip -q /tmp/cmdline-tools.zip -d "${ANDROID_HOME}/cmdline-tools" \
 && mv "${ANDROID_HOME}/cmdline-tools/cmdline-tools" "${ANDROID_HOME}/cmdline-tools/latest" \
 && rm -f /tmp/cmdline-tools.zip

# 许可证：AGP 在构建时需要 licenses 目录已存在且包含已接受的哈希。
COPY ci/sdkmanager.sh /opt/sdkmanager.sh
RUN bash -euo pipefail -c 'source /opt/sdkmanager.sh; sdkmanager_with_yes sdkmanager --sdk_root="$ANDROID_HOME" --licenses'

# 一次性装齐 app:verify 需要的全部组件。
RUN sdkmanager --sdk_root="${ANDROID_HOME}" \
      "platform-tools" \
      "platforms;android-37.0" \
      "build-tools;37.0.0" \
      "build-tools;36.0.0" \
      "ndk;27.1.12297006" \
      "cmake;3.22.1"

# 构建期自校验：镜像里缺任何一个组件都让镜像构建失败，
# 而不是等到 CI 的 app:verify 才在 Gradle 深处报错。
RUN set -eu; \
    for component in \
      platforms/android-37.0 \
      build-tools/37.0.0 \
      build-tools/36.0.0 \
      ndk/27.1.12297006 \
      cmake/3.22.1; do \
      test -d "${ANDROID_HOME}/${component}" || { echo "镜像缺少 ${component}"; exit 1; }; \
    done; \
    echo "Android 工具链校验通过"; \
    ls -d "${ANDROID_HOME}"/platforms/* "${ANDROID_HOME}"/build-tools/*

# 预置 Gradle 用户目录，避免 CI 首次运行写入无权限路径。
ENV GRADLE_USER_HOME=/opt/gradle-home
RUN mkdir -p "${GRADLE_USER_HOME}"

WORKDIR /build
