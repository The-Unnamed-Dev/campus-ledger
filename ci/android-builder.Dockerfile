# 可选的 Android CI 构建镜像（供 app:verify 使用）。
#
# 现状：本项目没有可用的镜像仓库——GitLab 未启用 Container Registry
# （/<项目>/container_registry 返回 404，主机上的 /v2/ 是依赖代理），
# 因此拿不到 image@sha256 引用。app:verify 默认使用可校验的工作区工具链缓存；
# 无缓存时在 job 内按固定版本冷安装。这个 Dockerfile 也用于本地 Linux 门禁，
# 或将来有 registry 时构建一次、打上不可变摘要供 Runner 复用。
#
# 版本与 CI 安装脚本、app/android/build.gradle 的 ext 块、README 的 S2 基线一致：
#   JDK 17 / platform 35 与 37.0 / build-tools 37.0.0 与 36.0.0 /
#   NDK 27.1.12297006 / CMake 3.22.1
# Platform 35 与 build-tools 36.0.0 由依赖模块使用；缺了会触发 AGP 在构建中途
# 联网补装，只读 SDK 或离线 runner 会在那里失败，必须镜像制备阶段装齐。
#
# 构建与发布（由有 registry 写权限的人执行）：
#   docker build -f ci/android-builder.Dockerfile -t <registry>/campus-ledger/android-builder:jdk17-sdk37 .
#   docker push <registry>/campus-ledger/android-builder:jdk17-sdk37
#   docker inspect --format='{{index .RepoDigests 0}}' <registry>/campus-ledger/android-builder:jdk17-sdk37
# 然后把 RepoDigest（image@sha256:...）配到项目 CI/CD Variable `ANDROID_BUILDER_IMAGE`。

FROM node:22.23.4-bookworm

ARG CMDLINE_TOOLS_VERSION=16111833
ARG CMDLINE_TOOLS_SHA1=e025545c62a8e64c7559119566a569fb1dec5f60
ARG JDK_URL=https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/linux/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21_9.tar.gz
ARG JDK_SHA256=8b9b611d917e3dfd8419d3566b5949226f69b052fed7e109c1368add1dfe8711

ENV JAVA_HOME=/opt/jdk \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    DEBIAN_FRONTEND=noninteractive

ENV PATH=${JAVA_HOME}/bin:${ANDROID_HOME}/platform-tools:${ANDROID_HOME}/cmdline-tools/latest/bin:${PATH}

# Node 基线固定 22.23.4；JDK 使用与 ci/install-android-toolchain.sh 相同的归档和 SHA-256。
RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/jdk.tar.gz "$JDK_URL" \
 && echo "$JDK_SHA256  /tmp/jdk.tar.gz" | sha256sum --check --status \
 && mkdir -p "$JAVA_HOME" \
 && tar -xzf /tmp/jdk.tar.gz -C "$JAVA_HOME" --strip-components=1 \
 && rm -f /tmp/jdk.tar.gz \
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
COPY ci/android-toolchain.lock /opt/android-toolchain.lock
RUN bash -euo pipefail -c 'source /opt/sdkmanager.sh; sdkmanager_with_yes sdkmanager --sdk_root="$ANDROID_HOME" --licenses'

# 一次性装齐 app:verify 需要的全部组件。
RUN sdkmanager --sdk_root="${ANDROID_HOME}" \
      "platform-tools" \
      "platforms;android-35" \
      "platforms;android-37.0" \
      "build-tools;37.0.0" \
      "build-tools;36.0.0" \
      "ndk;27.1.12297006" \
      "cmake;3.22.1"

# 构建期自校验：按仓库哈希基线核对组件、版本元数据和许可，缺文件或内容不符都让镜像构建失败。
RUN bash -euo pipefail -c 'set -e; \
    : > /opt/android-sdk.sha256; \
    while read -r marker path expected; do \
      expected="$(printf "%s" "$expected" | tr -d "\r" | tr "[:upper:]" "[:lower:]")"; \
      if [ "$marker" = hash ]; then printf "%s  %s\n" "$expected" "$path" >> /opt/android-sdk.sha256; fi; \
    done < /opt/android-toolchain.lock; \
    (cd "$ANDROID_HOME" && sha256sum --check --status /opt/android-sdk.sha256); \
    expected="$(sed -n "s/^JDK_JAVA_VERSION=//p" /opt/android-toolchain.lock | tr -d "\r")"; \
    grep -F "JAVA_VERSION=\"$expected\"" "$JAVA_HOME/release" > /dev/null; \
    "$JAVA_HOME/bin/java" -version 2>&1 | grep -F "\"$expected" > /dev/null; \
    echo "Android 工具链哈希与 JDK 版本校验通过"; \
    ls -d "${ANDROID_HOME}"/platforms/* "${ANDROID_HOME}"/build-tools/*'

# 预置 Gradle 用户目录，避免 CI 首次运行写入无权限路径。
ENV GRADLE_USER_HOME=/opt/gradle-home
RUN mkdir -p "${GRADLE_USER_HOME}"

WORKDIR /build
