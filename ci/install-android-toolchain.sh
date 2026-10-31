#!/usr/bin/env bash
# 在当前环境里按固定版本准备 Android 构建工具链，并写出可直接 source 的环境文件。
#
# 为什么不是「用预装好的工具链镜像」：
# 本项目的 GitLab 没有启用 Container Registry（/<项目>/container_registry 返回 404），
# 校内也没有可推送的镜像仓库，因此拿不到一个带 digest 的镜像引用。这里用
# 固定版本 + 校验值把同一套工具链装进工作目录并缓存，效果等价于镜像，
# 但不需要任何镜像仓库或平台权限。
#
# 幂等：如果当前环境已具备 JDK 17 与全部 SDK 组件（例如换了自带工具链的镜像），
# 只写出环境文件后直接退出，不下载任何东西。
#
# 用法（CI 里两行）：
#   bash ci/install-android-toolchain.sh
#   . .android-toolchain/env.sh
set -euo pipefail

# ---------------------------------------------------------------- 固定版本
# 改版本只改这一段；cache key 绑定了本文件，改动会自动让缓存失效。
JDK_VERSION='17.0.21+9'
JDK_URL='https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/linux/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21_9.tar.gz'
# 校验值取自 Adoptium 官方 API（api.adoptium.net v3 assets），与镜像内容一致。
JDK_SHA256='8b9b611d917e3dfd8419d3566b5949226f69b052fed7e109c1368add1dfe8711'

CMDLINE_TOOLS_URL='https://dl.google.com/android/repository/commandlinetools-linux-16111833_latest.zip'
# Google 的仓库清单只提供 sha1，没有 sha256。
CMDLINE_TOOLS_SHA1='e025545c62a8e64c7559119566a569fb1dec5f60'

# build-tools 36.0.0 是 AGP 9.2 的默认值，library 模块会用到，必须一起装。
SDK_PACKAGES=(
  'platform-tools'
  'platforms;android-37.0'
  'build-tools;37.0.0'
  'build-tools;36.0.0'
  'ndk;27.1.12297006'
  'cmake;3.22.1'
)
REQUIRED_PATHS=(
  'platforms/android-37.0'
  'build-tools/37.0.0'
  'build-tools/36.0.0'
  'ndk/27.1.12297006'
  'cmake/3.22.1'
)

ROOT="${CI_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PREFIX="$ROOT/.android-toolchain"
SDK="$PREFIX/sdk"
ENV_FILE="$PREFIX/env.sh"

log() { printf '[toolchain] %s\n' "$*"; }
fail() { printf '[toolchain] 失败：%s\n' "$*" >&2; exit 1; }

# cmdline-tools 压缩包是脚本自己用 curl 下的，所以这个地址可以覆盖。
# 注意：SDK 组件由 sdkmanager 下载，新版 sdkmanager 只是转调 Android CLI，
# 已实测忽略 SDK_TEST_BASE_URL，这里不提供无效的开关。若 runner 访问不了
# dl.google.com，请改为提供一个预装工具链的镜像（ANDROID_BUILDER_IMAGE）。
CMDLINE_TOOLS_URL="${ANDROID_CMDLINE_TOOLS_URL:-$CMDLINE_TOOLS_URL}"

# Java 大版本，取不到时输出空串。
java_major() {
  local home="${1:-}"
  [ -n "$home" ] && [ -x "$home/bin/java" ] || { printf ''; return; }
  "$home/bin/java" -version 2>&1 | sed -n 's/.*version "\([0-9][0-9]*\).*/\1/p' | head -1
}

# 目录里是否五个组件齐全。
sdk_complete() {
  local dir="${1:-}"
  [ -n "$dir" ] || return 1
  local p
  for p in "${REQUIRED_PATHS[@]}"; do
    [ -e "$dir/$p" ] || return 1
  done
  return 0
}

write_env() {
  local java_home="$1" sdk_dir="$2"
  mkdir -p "$(dirname "$ENV_FILE")"
  cat > "$ENV_FILE" <<EOF
# 由 ci/install-android-toolchain.sh 生成，勿手工编辑。
export JAVA_HOME='$java_home'
export ANDROID_HOME='$sdk_dir'
export ANDROID_SDK_ROOT='$sdk_dir'
export PATH="\$JAVA_HOME/bin:\$ANDROID_HOME/platform-tools:\$ANDROID_HOME/cmdline-tools/latest/bin:\$PATH"
EOF
  log "环境文件：$ENV_FILE"
}

# ------------------------------------------------- 1. 已有完整工具链则直接复用
existing_java_home="${JAVA_HOME:-}"
existing_sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ "$(java_major "$existing_java_home")" = '17' ] && sdk_complete "$existing_sdk"; then
  log "当前环境已具备 JDK 17 与全部 SDK 组件，跳过安装"
  log "JAVA_HOME=$existing_java_home"
  log "ANDROID_HOME=$existing_sdk"
  write_env "$existing_java_home" "$existing_sdk"
  exit 0
fi

log "开始准备工具链（目标目录：$PREFIX）"
mkdir -p "$PREFIX" "$PREFIX/downloads"

# ------------------------------------------------- 2. 依赖的外部命令
if ! command -v unzip > /dev/null 2>&1; then
  log '安装 unzip'
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends unzip > /dev/null
fi
command -v curl > /dev/null 2>&1 || fail '缺少 curl'
command -v sha256sum > /dev/null 2>&1 || fail '缺少 sha256sum'

# ------------------------------------------------- 3. JDK 17
if [ "$(java_major "$PREFIX/jdk")" = '17' ]; then
  log "JDK $JDK_VERSION 已存在，跳过下载"
else
  archive="$PREFIX/downloads/jdk.tar.gz"
  if [ ! -f "$archive" ]; then
    log "下载 JDK $JDK_VERSION"
    curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 -o "$archive" "$JDK_URL" \
      || fail "JDK 下载失败：$JDK_URL"
  fi
  actual_sha="$(sha256sum "$archive" | cut -d' ' -f1)"
  if [ "$actual_sha" != "$JDK_SHA256" ]; then
    rm -f "$archive"
    fail "JDK 校验值不符：期望 $JDK_SHA256，实际 $actual_sha"
  fi
  log 'JDK 校验通过，解压'
  rm -rf "$PREFIX/jdk.tmp" && mkdir -p "$PREFIX/jdk.tmp"
  tar -xzf "$archive" -C "$PREFIX/jdk.tmp"
  rm -rf "$PREFIX/jdk"
  mv "$(find "$PREFIX/jdk.tmp" -maxdepth 1 -mindepth 1 -type d | head -1)" "$PREFIX/jdk"
  rm -rf "$PREFIX/jdk.tmp" "$archive"
fi
[ "$(java_major "$PREFIX/jdk")" = '17' ] || fail '解压后的 JDK 不是 17'

# ------------------------------------------------- 4. Android cmdline-tools
sdkmanager="$SDK/cmdline-tools/latest/bin/sdkmanager"
if [ -x "$sdkmanager" ]; then
  log 'cmdline-tools 已存在，跳过下载'
else
  zip="$PREFIX/downloads/cmdline-tools.zip"
  if [ ! -f "$zip" ]; then
    log '下载 Android cmdline-tools'
    curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 -o "$zip" "$CMDLINE_TOOLS_URL" \
      || fail "cmdline-tools 下载失败：$CMDLINE_TOOLS_URL"
  fi
  actual_sha1="$(sha1sum "$zip" | cut -d' ' -f1)"
  if [ "$actual_sha1" != "$CMDLINE_TOOLS_SHA1" ]; then
    rm -f "$zip"
    fail "cmdline-tools 校验值不符：期望 $CMDLINE_TOOLS_SHA1，实际 $actual_sha1"
  fi
  log 'cmdline-tools 校验通过，解压'
  rm -rf "$SDK/cmdline-tools" "$PREFIX/downloads/ct"
  mkdir -p "$SDK/cmdline-tools" "$PREFIX/downloads/ct"
  unzip -q -o "$zip" -d "$PREFIX/downloads/ct"
  mv "$PREFIX/downloads/ct/cmdline-tools" "$SDK/cmdline-tools/latest"
  rm -rf "$PREFIX/downloads/ct" "$zip"
fi
[ -x "$sdkmanager" ] || fail "cmdline-tools 解压后找不到 sdkmanager：$sdkmanager"

export JAVA_HOME="$PREFIX/jdk"
export PATH="$JAVA_HOME/bin:$PATH"

# ------------------------------------------------- 5. SDK 组件
if sdk_complete "$SDK"; then
  log 'SDK 组件已齐全，跳过安装'
else
  log '接受许可协议'
  # sdkmanager 在 stdin 关闭时会非零退出，这里不视为失败：真正的判据是下面的组件检查。
  (yes | "$sdkmanager" --sdk_root="$SDK" --licenses > /dev/null 2>&1) || true

  log "安装 SDK 组件：${SDK_PACKAGES[*]}"
  (yes | "$sdkmanager" --sdk_root="$SDK" --install "${SDK_PACKAGES[@]}") || true
fi

missing=()
for p in "${REQUIRED_PATHS[@]}"; do
  [ -e "$SDK/$p" ] || missing+=("$p")
done
if [ "${#missing[@]}" -gt 0 ]; then
  fail "SDK 组件缺失：${missing[*]}（sdkmanager 输出见上方日志）"
fi

# ------------------------------------------------- 6. 写出环境并自检
write_env "$PREFIX/jdk" "$SDK"
log '自检：'
"$JAVA_HOME/bin/java" -version 2>&1 | sed 's/^/[toolchain]   /'
log "  platform : $(ls "$SDK/platforms" | tr '\n' ' ')"
log "  build-tools: $(ls "$SDK/build-tools" | tr '\n' ' ')"
log "  ndk      : $(ls "$SDK/ndk" | tr '\n' ' ')"
log "  cmake    : $(ls "$SDK/cmake" | tr '\n' ' ')"
log '工具链就绪'
