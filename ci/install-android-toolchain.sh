#!/usr/bin/env bash
# Prepare the Linux x86-64 Android toolchain. Only the original archives are
# cached. Verify them before extraction or execution.
set -euo pipefail

ROOT="${GITHUB_WORKSPACE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PREFIX="$ROOT/.android-toolchain"
ARCHIVES="$ROOT/.android-toolchain-cache"
ENV_FILE="$ROOT/.android-toolchain-env.sh"
LOCK_FILE="$ROOT/ci/android-toolchain.lock"
GRADLE_PROPS="$ROOT/app/android/gradle/wrapper/gradle-wrapper.properties"
DISK_LOG="$ROOT/.disk-report.txt"
MIN_FREE_MB="${ANDROID_MIN_FREE_MB:-5120}"
STAGE='启动'
STAGING=''
DOWNLOAD=''
ENV_TEMP=''
SOURCES=()
SOURCE_NAME=''

log() { printf '[toolchain] %s\n' "$*"; }
fail() { log "失败：$*" >&2; exit 1; }
stage() { STAGE="$1"; log "阶段：$1"; }

usage_mb() {
  if [ -e "$1" ]; then du -sm "$1" | awk 'NR==1 {print $1}'; else printf '0'; fi
}

disk_report() {
  local title="$1" path
  {
    printf '[toolchain] 空间诊断（%s）\n' "$title"
    for path in "$ROOT" "$PREFIX" "${GRADLE_USER_HOME:-$HOME/.gradle}" "${TMPDIR:-/tmp}"; do
      [ -e "$path" ] || continue
      printf '  %s\n' "$path"
      df -Pk "$path" | awk 'NR==2 {printf "    总=%dMB 可用=%dMB 使用率=%s\n", $2/1024, $4/1024, $5}'
      df -Pi "$path" | awk 'NR==2 {printf "    inode 可用=%s/%s\n", $4, $2}'
    done
    printf '  占用(MB)：sdk=%s jdk=%s archives=%s npm-cache=%s gradle=%s\n' \
      "$(usage_mb "$PREFIX/sdk")" "$(usage_mb "$PREFIX/jdk")" "$(usage_mb "$ARCHIVES")" \
      "$(usage_mb "$ROOT/.npm-cache")" "$(usage_mb "${GRADLE_USER_HOME:-$HOME/.gradle}")"
  } | tee -a "$DISK_LOG"
}

cleanup() {
  local status=$?
  [ -z "$STAGING" ] || rm -rf -- "$STAGING"
  [ -z "$DOWNLOAD" ] || rm -f -- "$DOWNLOAD"
  [ -z "$ENV_TEMP" ] || rm -f -- "$ENV_TEMP"
  if [ "$status" -ne 0 ]; then disk_report "失败现场（阶段：$STAGE，退出码 $status）" || :; fi
}
trap cleanup EXIT

require_space() {
  local available
  available="$(df -Pk "$ROOT" | awk 'NR==2 {print int($4/1024)}')"
  [ -n "$available" ] || return 0
  [ "$available" -ge "$MIN_FREE_MB" ] || fail "可用空间不足：只剩 ${available}MB，至少需要 ${MIN_FREE_MB}MB"
}

matches_sha256() {
  local path="$1" expected="$2" actual
  [ -f "$path" ] && [ ! -L "$path" ] || return 1
  actual="$(sha256sum < "$path")" || return 1
  [ "${actual%% *}" = "$expected" ]
}

# A downloaded file is never published into the cache before its digest passes.
# Several sources may be given for one archive; they are tried in order and each
# one has to yield the same bytes, so a mirror that silently serves something
# else is skipped instead of poisoning the cache.
ensure_archive() {
  local name="$1" expected="$2" url target="$ARCHIVES/$1" host
  shift 2
  if matches_sha256 "$target" "$expected"; then
    log "归档命中：$name"
    return
  fi
  if [ -e "$target" ] || [ -L "$target" ]; then
    log "归档无效，重新下载：$name"
    rm -rf -- "$target"
  fi
  DOWNLOAD="$(mktemp "$ARCHIVES/.download.XXXXXX")"
  for url in "$@"; do
    host="${url#https://}"
    host="${host%%/*}"
    log "下载归档：$name（$host）"
    if curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 900 -o "$DOWNLOAD" "$url" \
      && matches_sha256 "$DOWNLOAD" "$expected"; then
      mv -f -- "$DOWNLOAD" "$target"
      DOWNLOAD=''
      return
    fi
    log "下载或校验失败：$name（$host）"
  done
  fail "无法取得匹配 SHA-256 的归档：$name"
}

# The lock keeps one URL per archive line, or several separated by '|'. Extra
# sources only buy anything when they serve the same file name and bytes, so the
# field is rejected unless every entry matches the basename the cache uses.
parse_sources() {
  local dest="$1" field="$2" source
  SOURCES=()
  IFS='|' read -r -a SOURCES <<< "$field"
  [ "${#SOURCES[@]}" -gt 0 ] || fail "无效的归档锁：$dest"
  SOURCE_NAME="${SOURCES[0]##*/}"
  [[ "$SOURCE_NAME" =~ ^[a-zA-Z0-9._+-]+\.(zip|tar\.gz)$ ]] || fail "无效的归档锁：$dest"
  for source in "${SOURCES[@]}"; do
    [[ "$source" == https://* ]] || fail "归档源必须是 HTTPS：$dest"
    [ "${source##*/}" = "$SOURCE_NAME" ] || fail "归档源文件名不一致：$dest"
  done
}

# Hash names, modes, files and symlink targets. Ignore ownership and times so
# the same content can be mounted read-only by another user.
tree_sha256() {
  tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner --format=gnu \
    -cf - -C "$1" . | sha256sum | cut -d' ' -f1
}

verified_tree() {
  local dir="$1" name="$2" expected actual
  [ -n "$dir" ] && [ -d "$dir" ] || return 1
  expected="$(awk -v key="$name" '$1 == "tree" && $2 == key {print $3}' "$LOCK_FILE")"
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || return 1
  actual="$(tree_sha256 "$dir")" || return 1
  [ "$actual" = "$expected" ]
}

unpack_archive() {
  local dest="$1" archive_root="$2" archive="$3" extracted="$STAGING/unzip"
  mkdir -p -- "$(dirname "$dest")"
  if [ "$archive_root" = '-' ]; then
    mkdir -- "$dest"
    tar -xzf "$archive" --strip-components=1 -C "$dest"
  elif [ "$archive_root" = '.' ]; then
    mkdir -- "$dest"
    unzip -q "$archive" -d "$dest"
  else
    unzip -q "$archive" -d "$extracted"
    mv -- "$extracted/$archive_root" "$dest"
    rmdir -- "$extracted"
  fi
}

# AGP reads local package metadata to resolve API 37.0 and other SDK packages.
# Write it during preparation so AGP never has to generate it in a read-only SDK.
write_package_xml() {
  local dest="$1" package="$2" revision="$3" api="$4" extension="$5"
  local major minor micro
  IFS=. read -r major minor micro <<< "$revision"
  {
    printf '<common:repository xmlns:common="http://schemas.android.com/repository/android/common/02"\n'
    printf '  xmlns:generic="http://schemas.android.com/repository/android/generic/02"\n'
    printf '  xmlns:sdk="http://schemas.android.com/sdk/android/repo/repository2/04"\n'
    printf '  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n'
    printf '  <localPackage path="%s">\n' "${package//\//;}"
    if [ -n "$api" ]; then
      printf '    <type-details xsi:type="sdk:platformDetailsType">\n'
      printf '      <api-level>%s</api-level><extension-level>%s</extension-level>\n' "$api" "$extension"
      printf '      <base-extension>true</base-extension><layoutlib api="15"/>\n'
      printf '    </type-details>\n'
    else
      printf '    <type-details xsi:type="generic:genericDetailsType"/>\n'
    fi
    printf '    <revision><major>%s</major>' "$major"
    if [ -n "$minor" ]; then printf '<minor>%s</minor>' "$minor"; fi
    if [ -n "$micro" ]; then printf '<micro>%s</micro>' "$micro"; fi
    printf '</revision>\n    <display-name>%s</display-name>\n' "$package"
    printf '  </localPackage>\n</common:repository>\n'
  } > "$dest/package.xml"
}

install_toolchain() {
  local kind dest archive_root url expected revision api extension name
  stage '归档校验与解包'
  require_space
  if ! command -v unzip >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends unzip > /dev/null
  fi
  STAGING="$(mktemp -d "$PREFIX/install.XXXXXX")"
  # .gitattributes 保证 CI 上是 LF；本地 Windows 检出是 CRLF，读锁时统一去掉 \r，
  # 否则 URL 尾部会带上回车，curl 直接失败而看不出原因。
  while read -r kind dest archive_root url expected revision api extension; do
    [ "$kind" = 'archive' ] || continue
    parse_sources "$dest" "$url"
    name="$SOURCE_NAME"
    [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || fail "无效的归档锁：$dest"
    ensure_archive "$name" "$expected" "${SOURCES[@]}"
    unpack_archive "$STAGING/$dest" "$archive_root" "$ARCHIVES/$name"
    if [ -n "$revision" ]; then
      write_package_xml "$STAGING/$dest" "${dest#sdk/}" "$revision" "$api" "$extension"
    fi
  done < <(tr -d '\r' < "$LOCK_FILE")

  # Same accepted Android SDK license as the previous sdkmanager --licenses step.
  mkdir -p "$STAGING/sdk/licenses"
  printf '\n24333f8a63b6825ea9c5514f83c2829b004d1fee' > "$STAGING/sdk/licenses/android-sdk-license"
  [ -x "$STAGING/jdk/bin/java" ] && [ -x "$STAGING/sdk/platform-tools/adb" ] \
    || fail '锁文件解包后缺少 JDK 或 SDK'
  rm -rf -- "$PREFIX/jdk" "$PREFIX/sdk"
  mv -- "$STAGING/jdk" "$STAGING/sdk" "$PREFIX/"
  log '工作区工具链准备完成'
}

# Keep the verified original ZIP in the archive cache: the wrapper deletes
# its own copy after extraction.
ensure_gradle_dist() {
  local url expected metadata name hash dir target source
  url="$(sed -n 's/^distributionUrl=//p' "$GRADLE_PROPS" | tr -d '\r' | sed 's/\\:/:/g')"
  expected="$(sed -n 's/^distributionSha256Sum=//p' "$GRADLE_PROPS" | tr -d '\r')"
  [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]] || fail 'wrapper 必须配置合法的 distributionSha256Sum'
  expected="${expected,,}"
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
  source="${GRADLE_DIST_SOURCE:-https://mirrors.cloud.tencent.com/gradle/$name}"
  if [ "${GITHUB_ACTIONS:-}" = 'true' ] && [ -z "${GRADLE_DIST_SOURCE:-}" ]; then
    ensure_archive "$name" "$expected" "$url" "$source"
  else
    ensure_archive "$name" "$expected" "$source" "$url"
  fi
  mkdir -p -- "$dir"
  rm -f -- "$target"
  cp -- "$ARCHIVES/$name" "$target"
}

write_env() {
  ENV_TEMP="$(mktemp "$ROOT/.android-toolchain-env.XXXXXX")"
  {
    printf 'export JAVA_HOME=%q\n' "$1"
    printf 'export ANDROID_HOME=%q\n' "$2"
    printf 'export ANDROID_SDK_ROOT=%q\n' "$2"
    printf '%s\n' 'export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"'
  } > "$ENV_TEMP"
  mv -f -- "$ENV_TEMP" "$ENV_FILE"
  ENV_TEMP=''
}

case "${1:-}" in
  ''|--sdk-only) ;;
  *) fail '未知安装参数' ;;
esac
[ -f "$LOCK_FILE" ] || fail '缺少 Android 工具链锁文件'
[ ! -L "$PREFIX" ] && [ ! -L "$ARCHIVES" ] || fail '工具链工作区及缓存目录不得是符号链接'
mkdir -p -- "$PREFIX" "$ARCHIVES"
rm -f -- "$ENV_FILE"

jdk="${JAVA_HOME:-}"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ "${1:-}" != '--sdk-only' ] && verified_tree "$jdk" jdk && verified_tree "$sdk" sdk; then
  log '复用外部预装工具链（JDK 与 SDK 内容完整）'
else
  if [ -n "$jdk" ] || [ -n "$sdk" ]; then log '外部预装工具链不可复用，准备工作区工具链'; fi
  disk_report '安装前'
  install_toolchain
  jdk="$PREFIX/jdk"
  sdk="$PREFIX/sdk"
fi

if [ "${1:-}" = '--sdk-only' ]; then
  verified_tree "$jdk" jdk && verified_tree "$sdk" sdk || fail '预装镜像工具链内容与锁文件不一致'
else
  stage 'Gradle 发行包'
  ensure_gradle_dist
fi
write_env "$jdk" "$sdk"
disk_report '完成'
log '构建环境就绪'
