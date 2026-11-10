#!/usr/bin/env bash
# 在当前环境里按固定版本准备 Android 构建环境，并写出可直接 source 的环境文件。
#
# 按以下顺序选择工具链：
#   1. JAVA_HOME 与 ANDROID_HOME/ANDROID_SDK_ROOT 指向的完整外部预装工具链，
#      可以是预装镜像或 Runner 提供的只读挂载；
#   2. .android-toolchain/ 中经校验的工作区工具链缓存；
#   3. 在工作区按固定版本完整冷安装，供干净环境和故障恢复使用。
# 完整命中时不下载 JDK、cmdline-tools、SDK/NDK；Gradle 发行包仍按 wrapper 的
# SHA-256 校验。组件不全、版本不符或校验失败都要明确失败或回退，不静默跳过。
#
# 准备两样东西：
#   1. JDK 17 与七个 SDK 包（工具链）
#   2. Gradle 发行包（预置到 wrapper 期望的位置，绕开 wrapper 的 10 秒读超时）
#
# 用法（CI 里两行）：
#   bash ci/install-android-toolchain.sh
#   . .android-toolchain-env.sh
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

# Platform 35 与 build-tools 36.0.0 由依赖模块使用，缺了会让 AGP 在构建中途补装。
SDK_PACKAGES=(
  'platform-tools'
  'platforms;android-35'
  'platforms;android-37.0'
  'build-tools;37.0.0'
  'build-tools;36.0.0'
  'ndk;27.1.12297006'
  'cmake;3.22.1'
)

ROOT="${CI_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PREFIX="$ROOT/.android-toolchain"
SDK="$PREFIX/sdk"
ENV_FILE="$ROOT/.android-toolchain-env.sh"
LOCK_FILE="$ROOT/ci/android-toolchain.lock"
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

# 外部预装和缓存复用都要求 JDK 的三个关键命令、release 版本和运行时版本一致。
jdk_verified() {
  local home="${1:-}" expected actual tool
  [ -n "$home" ] && [ -f "$LOCK_FILE" ] || return 1
  for tool in java javac jar; do
    [ -x "$home/bin/$tool" ] || return 1
  done
  expected="$(sed -n 's/^JDK_JAVA_VERSION=//p' "$LOCK_FILE" | head -1 | tr -d '\r')"
  [ -n "$expected" ] || return 1
  [ -s "$home/release" ] || return 1
  actual="$(sed -n 's/^JAVA_VERSION="\([^"]*\)".*/\1/p' "$home/release" | head -1 | tr -d '\r')"
  [ "$actual" = "$expected" ] || return 1
  "$home/bin/java" -version 2>&1 | grep -F "\"$expected" > /dev/null
}

declare -a SDK_MISSING=()

# 新版仓库只发布 android-37.0；兼容预装镜像可能的旧布局 android-37。
resolve_sdk_path() {
  local dir="$1" p="$2" alt
  if [ -s "$dir/$p" ]; then printf '%s' "$dir/$p"; return 0; fi
  if [[ "$p" == platforms/android-37.0/* ]]; then
    alt="${p/android-37.0/android-37}"
    if [ -s "$dir/$alt" ]; then printf '%s' "$dir/$alt"; return 0; fi
  fi
  return 1
}

locked_hash() {
  awk -v p="$1" '$1 == "hash" && $2 == p { gsub(/\r/, "", $3); print tolower($3); exit }' "$LOCK_FILE"
}

cmdline_tools_verified() {
  local dir="$1" manager props expected actual
  manager="$dir/cmdline-tools/latest/bin/sdkmanager"
  props="$dir/cmdline-tools/latest/source.properties"
  [ -x "$manager" ] && [ -s "$props" ] || return 1
  expected="$(locked_hash 'cmdline-tools/latest/source.properties')"
  [ -n "$expected" ] || return 1
  actual="$(sha256sum "$props" | cut -d' ' -f1)" || return 1
  [ "$actual" = "$expected" ]
}

# 按仓库锁文件逐项校验内容哈希；非空垃圾文件和版本元数据改动都不能冒充缓存命中。
sdk_complete() {
  local dir="${1:-}" marker p expected resolved actual entries=0
  SDK_MISSING=()
  if [ -z "$dir" ]; then
    SDK_MISSING=('未设置 SDK 路径')
    return 1
  fi
  if [ ! -f "$LOCK_FILE" ]; then
    SDK_MISSING+=("缺少锁文件 $LOCK_FILE")
    return 1
  fi
  while read -r marker p expected; do
    [ "$marker" = 'hash' ] || continue
    entries=$((entries + 1))
    expected="${expected%$'\r'}"
    expected="$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')"
    if ! [[ "$expected" =~ ^[a-f0-9]{64}$ ]]; then
      SDK_MISSING+=("锁文件格式错误：$p")
      continue
    fi
    if ! resolved="$(resolve_sdk_path "$dir" "$p")"; then
      SDK_MISSING+=("组件缺失或为空：$p")
      continue
    fi
    if ! actual="$(sha256sum "$resolved" | cut -d' ' -f1)"; then
      SDK_MISSING+=("无法计算校验值：$p")
      continue
    fi
    [ "$actual" = "$expected" ] || SDK_MISSING+=("组件校验失败：$p")
  done < "$LOCK_FILE"
  [ "$entries" -gt 0 ] || SDK_MISSING+=('锁文件没有校验项')
  [ "${#SDK_MISSING[@]}" -eq 0 ]
}

report_sdk_missing() {
  local p
  [ "${#SDK_MISSING[@]}" -gt 0 ] || return 0
  for p in "${SDK_MISSING[@]}"; do
    log "  $p"
  done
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

reuse_toolchain() {
  local label="$1" java_home="$2" sdk_dir="$3"
  log "复用$label：JDK 17 与全部 SDK 组件已通过校验"
  "$java_home/bin/java" -version 2>&1 | sed 's/^/[toolchain]   /'
  log "JAVA_HOME=$java_home"
  log "ANDROID_HOME=$sdk_dir"
  write_env "$java_home" "$sdk_dir"
  ensure_gradle_dist
  disk_report "复用$label"
  log '构建环境就绪'
}

# ------------------------------------------------- 1. 完整外部预装工具链则直接复用
existing_java_home="${JAVA_HOME:-}"
existing_sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
existing_java_major="$(java_major "$existing_java_home")"
if jdk_verified "$existing_java_home"; then existing_jdk_ok=1; else existing_jdk_ok=0; fi
if sdk_complete "$existing_sdk"; then sdk_ok=1; else sdk_ok=0; fi
if [ "$existing_jdk_ok" -eq 1 ] && [ "$sdk_ok" -eq 1 ]; then
  reuse_toolchain '外部预装工具链' "$existing_java_home" "$existing_sdk"
  exit 0
fi
if [ -n "$existing_java_home" ] || [ -n "$existing_sdk" ]; then
  log '外部预装工具链不可复用，继续检查工作区工具链：'
  [ "$existing_jdk_ok" -eq 1 ] || log "  JDK 校验未通过（大版本 ${existing_java_major:-未检出}）"
  report_sdk_missing
fi

# ------------------------------------------------- 2. 完整工作区工具链缓存则直接复用
cached_java_home="$PREFIX/jdk"
cached_java_major="$(java_major "$cached_java_home")"
if jdk_verified "$cached_java_home"; then cached_jdk_ok=1; else cached_jdk_ok=0; fi
if sdk_complete "$SDK"; then cached_sdk_ok=1; else cached_sdk_ok=0; fi
if [ "$cached_jdk_ok" -eq 1 ] && [ "$cached_sdk_ok" -eq 1 ]; then
  reuse_toolchain '工作区工具链缓存' "$cached_java_home" "$SDK"
  exit 0
fi
if [ -e "$PREFIX" ]; then
  log '工作区工具链缓存不完整，执行校验安装：'
  [ "$cached_jdk_ok" -eq 1 ] || log "  JDK 校验未通过（大版本 ${cached_java_major:-未检出}）"
  report_sdk_missing
  cache_corrupt=0
  if [ "${#SDK_MISSING[@]}" -gt 0 ]; then
    for issue in "${SDK_MISSING[@]}"; do
      case "$issue" in
        *'校验失败'*|*'锁文件格式错误'*|*'无法计算校验值'*|*'锁文件没有校验项'*|*'缺少锁文件'*) cache_corrupt=1 ;;
      esac
    done
  fi
  if [ "$cache_corrupt" -eq 1 ]; then
    log '缓存内容校验失败，清除工作区 SDK 后完整重装'
    rm -rf "$SDK"
  fi
fi

# ------------------------------------------------- 3. 干净环境完整冷安装
stage '工具链安装'
log "开始准备工具链（目标目录：$PREFIX）"
export ANDROID_HOME="$SDK"
export ANDROID_SDK_ROOT="$SDK"
require_space '安装前'
disk_report '安装前'
mkdir -p "$PREFIX" "$PREFIX/downloads"

# ------------------------------------------------- 4. 依赖的外部命令
if ! command -v unzip > /dev/null 2>&1; then
  log '安装 unzip'
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends unzip > /dev/null
fi
command -v curl > /dev/null 2>&1 || fail '缺少 curl'
command -v sha256sum > /dev/null 2>&1 || fail '缺少 sha256sum'
command -v sha1sum > /dev/null 2>&1 || fail '缺少 sha1sum'
command -v node > /dev/null 2>&1 || fail '缺少 node（用于计算 Gradle 缓存目录）'

# ------------------------------------------------- 5. JDK 17
stage 'JDK'
if jdk_verified "$PREFIX/jdk"; then
  log "JDK $JDK_VERSION 已校验，跳过下载"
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
jdk_verified "$PREFIX/jdk" || fail '解压后的 JDK 未通过版本校验'

# ------------------------------------------------- 6. Android cmdline-tools
stage 'cmdline-tools'
sdkmanager="$SDK/cmdline-tools/latest/bin/sdkmanager"
if cmdline_tools_verified "$SDK"; then
  log 'cmdline-tools 已校验，跳过下载'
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
cmdline_tools_verified "$SDK" || fail 'cmdline-tools 重装后仍未通过版本校验'

export JAVA_HOME="$PREFIX/jdk"
export PATH="$JAVA_HOME/bin:$PATH"

# ------------------------------------------------- 7. SDK 组件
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

if ! sdk_complete "$SDK"; then
  fail "SDK 组件缺失：${SDK_MISSING[*]}（sdkmanager 输出见上方日志）"
fi

# sdkmanager 会在 SDK 根目录留解压暂存；装完确认无误后再删，避免留下半个包。
rm -rf "$SDK/.temp" "$SDK/.downloadIntermediates" 2>/dev/null || true
disk_report 'SDK 组件安装完成'

# ------------------------------------------------- 8. Gradle 发行包
stage 'Gradle 发行包'
require_space 'Gradle 发行包预取前'
ensure_gradle_dist

# ------------------------------------------------- 9. 写出环境并自检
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
