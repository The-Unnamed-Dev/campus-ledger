#!/usr/bin/env bash
# 在当前环境里按固定版本准备 Android 构建环境，并写出可直接 source 的环境文件。
#
# 为什么不是「用预装好的工具链镜像」：
# 本项目的 GitLab 没有启用 Container Registry（/<项目>/container_registry 返回 404），
# 校内也没有可推送的镜像仓库，因此拿不到一个带 digest 的镜像引用。这里用
# 固定版本 + 校验值把同一套工具链装进工作目录，效果等价于镜像，
# 但不需要任何镜像仓库或平台权限。
#
# 准备两样东西：
#   1. JDK 17 与五个 SDK 组件（工具链）
#   2. Gradle 发行包（预置到 wrapper 期望的位置，绕开 wrapper 的 10 秒读超时）
#
# 幂等：已具备的部分一律跳过，不重复下载。
#
# 用法（CI 里两行）：
#   bash ci/install-android-toolchain.sh
#   . .android-toolchain/env.sh
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/sdkmanager.sh"

# ---------------------------------------------------------------- 固定版本
JDK_VERSION='17.0.21+9'
JDK_URL='https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/linux/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21_9.tar.gz'
# 校验值取自 Adoptium 官方 API（api.adoptium.net v3 assets），与镜像内容一致。
JDK_SHA256='8b9b611d917e3dfd8419d3566b5949226f69b052fed7e109c1368add1dfe8711'

CMDLINE_TOOLS_URL='https://dl.google.com/android/repository/commandlinetools-linux-16111833_latest.zip'
# Google 的仓库清单只提供 sha1，没有 sha256。
CMDLINE_TOOLS_SHA1='e025545c62a8e64c7559119566a569fb1dec5f60'

# Gradle 发行包：wrapper 的默认读超时只有 10 秒，runner 到 services.gradle.org 稍慢
# 就会以 `Downloading ... failed: timeout (10000ms)` 失败。这里改用 curl 预取，
# 放到 wrapper 期望的目录里。URL 和 SHA-256 唯一取自 wrapper 配置；
# 缓存命中也要验证，禁止把另一版本或未经校验的 ZIP 交给 wrapper。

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
  'platforms/android-37.0/android.jar'
  'build-tools/37.0.0/aapt2'
  'build-tools/36.0.0/aapt2'
  'ndk/27.1.12297006/ndk-build'
  'cmake/3.22.1/bin/cmake'
)

ROOT="${CI_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PREFIX="$ROOT/.android-toolchain"
SDK="$PREFIX/sdk"
ENV_FILE="$PREFIX/env.sh"
GRADLE_PROPS="$ROOT/app/android/gradle/wrapper/gradle-wrapper.properties"

log() { printf '[toolchain] %s\n' "$*"; }
fail() { printf '[toolchain] 失败：%s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- 空间诊断
# main 流水线 #143002 的 app:verify 在装 build-tools 36.0.0 时报 ENOSPC，
# 但当时的日志里没有任何容量/inode 数据，无法判断是工作区、临时目录、容器可写层
# 还是 Runner 配额耗尽。这里在每个阶段前后打印同一组指标，失败时再补一份现场，
# 让「到底是哪儿满了」可以从日志直接读出来。
DISK_LOG="$ROOT/.disk-report.txt"
# 本任务一次完整安装的实测峰值（见 README「磁盘占用」），留出安全余量。
MIN_FREE_MB="${ANDROID_MIN_FREE_MB:-4096}"
STAGE='启动'

stage() { STAGE="$1"; log "阶段：$1"; }

df_capacity() {
  df -Pk "$1" 2>/dev/null | awk 'NR==2 {printf "总=%dMB 可用=%dMB 使用率=%s", $2/1024, $4/1024, $5}'
}

df_inodes() {
  df -Pi "$1" 2>/dev/null | awk 'NR==2 {printf "inode 可用=%s/%s", $4, $2}'
}

usage_mb() {
  if [ -e "$1" ]; then du -sm "$1" 2>/dev/null | awk '{print $1}'; else printf '0'; fi
}

# 同时写到 stdout（job 日志）和文件（作为 artifact 供复核）。
disk_report() {
  local title="$1" path
  {
    printf '[toolchain] 空间诊断（%s）\n' "$title"
    for path in "$ROOT" "$PREFIX" "${GRADLE_USER_HOME:-$HOME/.gradle}" "${TMPDIR:-/tmp}"; do
      [ -e "$path" ] || continue
      printf '  %s\n    %s %s\n' "$path" "$(df_capacity "$path")" "$(df_inodes "$path")"
    done
    printf '  占用(MB)：sdk=%s jdk=%s downloads=%s npm-cache=%s gradle=%s\n' \
      "$(usage_mb "$SDK")" "$(usage_mb "$PREFIX/jdk")" "$(usage_mb "$PREFIX/downloads")" \
      "$(usage_mb "$ROOT/.npm-cache")" "$(usage_mb "${GRADLE_USER_HOME:-$HOME/.gradle}")"
  } | tee -a "$DISK_LOG"
}

free_mb() {
  df -Pk "$1" 2>/dev/null | awk 'NR==2 {print int($4/1024)}'
}

# 空间不够就别开始：半途 ENOSPC 会留下装了一半的 SDK，错误信息还指向具体的包，
# 反而掩盖真正原因。
require_space() {
  local path="${2:-$ROOT}" avail
  avail="$(free_mb "$path")"
  [ -n "$avail" ] || return 0
  if [ "$avail" -lt "$MIN_FREE_MB" ]; then
    disk_report "容量不足（$1）"
    fail "可用空间不足：$path 只剩 ${avail}MB，本阶段至少需要 ${MIN_FREE_MB}MB。请清理该文件系统，或把 job 定向到容量足够的 Runner（阈值可用 ANDROID_MIN_FREE_MB 调整）"
  fi
}

# set -e 触发失败时补一份现场，任何非零退出都会带上当时各文件系统的余量。
on_error() {
  local code=$?
  disk_report "失败现场（阶段：$STAGE，退出码 $code）"
  exit "$code"
}
trap on_error ERR

# 网络受限时的可选覆盖：cmdline-tools 压缩包由本脚本用 curl 下载，地址可以换。
# 注意：SDK 组件由 sdkmanager 下载，新版 sdkmanager 只是转调 Android CLI，
# 实测忽略 SDK_TEST_BASE_URL，这里不提供无效的开关。若 runner 访问不了
# dl.google.com，请改为提供一个预装工具链的镜像（ANDROID_BUILDER_IMAGE）。
CMDLINE_TOOLS_URL="${ANDROID_CMDLINE_TOOLS_URL:-$CMDLINE_TOOLS_URL}"

# Java 大版本，取不到时输出空串。
java_major() {
  local home="${1:-}"
  [ -n "$home" ] && [ -x "$home/bin/java" ] || { printf ''; return; }
  "$home/bin/java" -version 2>&1 | sed -n 's/.*version "\([0-9][0-9]*\).*/\1/p' | head -1
}

# 检查组件的必要文件，残留空目录不能代表安装成功。
sdk_complete() {
  local dir="${1:-}"
  [ -n "$dir" ] || return 1
  local p
  for p in "${REQUIRED_PATHS[@]}"; do
    [ -s "$dir/$p" ] || return 1
  done
  return 0
}

write_env() {
  local java_home="$1" sdk_dir="$2"
  mkdir -p "$(dirname "$ENV_FILE")"
  {
    printf '%s\n' '# 由 ci/install-android-toolchain.sh 生成，供 Bash source 使用。'
    printf 'export JAVA_HOME=%q\n' "$java_home"
    printf 'export ANDROID_HOME=%q\n' "$sdk_dir"
    printf 'export ANDROID_SDK_ROOT=%q\n' "$sdk_dir"
    printf '%s\n' 'export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"'
  } > "$ENV_FILE"
  log "环境文件：$ENV_FILE"
}

# 把 Gradle 发行包放到 wrapper 期望的位置。
#
# wrapper 的缓存目录是 <GRADLE_USER_HOME>/wrapper/dists/<发行包名>/<hash>/，
# 其中 hash 由 wrapper 内部用「distributionUrl 的 MD5 的 base36 表示」生成
# （见 Gradle 的 PathAssembler.getHash）。这里复现同一算法，保证路径一致；
# 已用本地实际目录名核对过结果。
ensure_gradle_dist() {
  [ -f "$GRADLE_PROPS" ] || fail "找不到 Gradle wrapper 配置：$GRADLE_PROPS"

  local url expected metadata name hash dir target source actual
  url="$(sed -n 's/^distributionUrl=//p' "$GRADLE_PROPS" | tr -d '\r' | sed 's/\\:/:/g')"
  [ -n "$url" ] || fail "无法从 $GRADLE_PROPS 读出 distributionUrl"
  expected="$(sed -n 's/^distributionSha256Sum=//p' "$GRADLE_PROPS" | tr -d '\r')"
  [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]] || fail 'wrapper 必须配置合法的 distributionSha256Sum'
  expected="$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')"
  metadata="$(node -e '
    const c = require("node:crypto");
    const u = process.argv[1];
    let parsed;
    try { parsed = new URL(u); } catch { process.exit(1); }
    const name = parsed.pathname.split("/").at(-1);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash || !/^gradle-[A-Za-z0-9.-]+-(bin|all)\.zip$/.test(name)) process.exit(1);
    const hash = BigInt("0x" + c.createHash("md5").update(u, "utf8").digest("hex")).toString(36);
    console.log(name + "\t" + hash);
  ' "$url")" || fail 'Gradle distributionUrl 无效：需要无凭据、无参数的 HTTPS 发行包 URL'
  IFS=$'\t' read -r name hash <<< "$metadata"

  dir="${GRADLE_USER_HOME:-$HOME/.gradle}/wrapper/dists/${name%.zip}/$hash"
  target="$dir/$name"
  if [ -f "$target" ]; then
    actual="$(sha256sum "$target" | cut -d' ' -f1)"
    if [ "$actual" != "$expected" ]; then
      rm -f -- "$target"
      fail "Gradle 缓存校验失败，已移除无效 ZIP：$name；请重试"
    fi
    log "Gradle 缓存校验通过（$name）"
    return 0
  fi

  mkdir -p "$dir"
  local staging="$dir/download.tmp"
  for source in "${GRADLE_DIST_SOURCE:-https://mirrors.cloud.tencent.com/gradle/$name}" "$url"; do
    log "下载 Gradle 发行包：$name"
    # 不用 wrapper 自己下载：它的读超时是 10 秒，慢一点就失败。
    if curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 900 -o "$staging" "$source"; then
      actual="$(sha256sum "$staging" | cut -d' ' -f1)"
      if [ "$actual" = "$expected" ]; then
        mv "$staging" "$target"
        log "Gradle 发行包校验通过"
        return 0
      fi
      log "校验值不符（实际 $actual），换下一个源"
    else
      log '下载失败，换下一个源'
    fi
  done

  rm -f "$staging"
  fail "Gradle 发行包下载或校验失败：$name"
}

# ------------------------------------------------- 1. 已有完整工具链则直接复用
existing_java_home="${JAVA_HOME:-}"
existing_sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ "$(java_major "$existing_java_home")" = '17' ] && sdk_complete "$existing_sdk"; then
  log "当前环境已具备 JDK 17 与全部 SDK 组件，跳过安装"
  log "JAVA_HOME=$existing_java_home"
  log "ANDROID_HOME=$existing_sdk"
  write_env "$existing_java_home" "$existing_sdk"
  ensure_gradle_dist
  disk_report '复用现有工具链'
  log '构建环境就绪'
  exit 0
fi

stage '工具链安装'
log "开始准备工具链（目标目录：$PREFIX）"
require_space '安装前'
disk_report '安装前'
mkdir -p "$PREFIX" "$PREFIX/downloads"

# ------------------------------------------------- 2. 依赖的外部命令
if ! command -v unzip > /dev/null 2>&1; then
  log '安装 unzip'
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends unzip > /dev/null
fi
command -v curl > /dev/null 2>&1 || fail '缺少 curl'
command -v sha256sum > /dev/null 2>&1 || fail '缺少 sha256sum'
command -v node > /dev/null 2>&1 || fail '缺少 node（用于计算 Gradle 缓存目录）'

# ------------------------------------------------- 3. JDK 17
stage 'JDK'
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
stage 'cmdline-tools'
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
stage 'SDK 组件'
# NDK 解压后约 2.5GB，是这一步的主要占用；装之前必须有足够余量，
# 否则会出现「装了一半 + ENOSPC」这种最难定位的失败。
require_space 'SDK 组件安装前'
if sdk_complete "$SDK"; then
  log 'SDK 组件已齐全，跳过安装'
else
  log '接受许可协议'
  sdkmanager_with_yes "$sdkmanager" --sdk_root="$SDK" --licenses

  log "安装 SDK 组件：${SDK_PACKAGES[*]}"
  sdkmanager_with_yes "$sdkmanager" --sdk_root="$SDK" --install "${SDK_PACKAGES[@]}"
fi

missing=()
for p in "${REQUIRED_PATHS[@]}"; do
  [ -s "$SDK/$p" ] || missing+=("$p")
done
if [ "${#missing[@]}" -gt 0 ]; then
  fail "SDK 组件缺失：${missing[*]}（sdkmanager 输出见上方日志）"
fi

# sdkmanager 会在 SDK 根目录留解压暂存；装完确认无误后再删，避免留下半个包。
rm -rf "$SDK/.temp" "$SDK/.downloadIntermediates" 2>/dev/null || true
disk_report 'SDK 组件安装完成'

# ------------------------------------------------- 6. Gradle 发行包
stage 'Gradle 发行包'
require_space 'Gradle 发行包预取前'
ensure_gradle_dist

# ------------------------------------------------- 7. 写出环境并自检
stage '自检'
write_env "$PREFIX/jdk" "$SDK"
log '自检：'
"$JAVA_HOME/bin/java" -version 2>&1 | sed 's/^/[toolchain]   /'
log "  platform : $(ls "$SDK/platforms" | tr '\n' ' ')"
log "  build-tools: $(ls "$SDK/build-tools" | tr '\n' ' ')"
log "  ndk      : $(ls "$SDK/ndk" | tr '\n' ' ')"
log "  cmake    : $(ls "$SDK/cmake" | tr '\n' ' ')"
# 下载暂存目录只服务本次安装，装完就是纯占用。
rm -rf "$PREFIX/downloads"
disk_report '完成'
log '构建环境就绪'
