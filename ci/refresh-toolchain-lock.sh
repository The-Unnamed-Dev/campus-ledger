#!/usr/bin/env bash
# 刷新 ci/android-toolchain.lock 中被镜像轮换掉的部分。
#
# 国内镜像站只保留各发行线的最新构建：Adoptium 一发新版，旧包就从目录里消失，
# 锁里的 URL 随之 404。这个脚本把「取镜像上最新版本 → 下载 → 算 SHA-256 →
# 改写锁 → 重算整树基线」收敛成一条命令，避免手工算哈希时抄错一位。
#
# 只处理 JDK。SDK/NDK 的版本由 Google repository2-3.xml 决定，极少变动，
# 且文件长期保留，不需要跟着刷新。
#
# 用法：
#   bash ci/refresh-toolchain-lock.sh --check   # 只探测锁内所有源当前是否可下载
#   bash ci/refresh-toolchain-lock.sh           # 把 JDK 更新到镜像上的最新 17 构建
#
# 需要 GNU tar 与 sha256sum，请在 Linux 或容器内运行：
#   docker run --rm -v "$PWD:/w" -w /w node:22.23.4-bookworm bash ci/refresh-toolchain-lock.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCK="$ROOT/ci/android-toolchain.lock"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

# 镜像顺序即回退顺序，写进锁文件。加镜像时确认它保留同一个文件名。
JDK_INDEX='https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/linux/'
JDK_MIRRORS=(
  'https://mirrors.tuna.tsinghua.edu.cn/Adoptium/17/jdk/x64/linux'
  'https://mirror.nju.edu.cn/adoptium/17/jdk/x64/linux'
)

log() { printf '[lock] %s\n' "$*"; }
fail() { log "失败：$*" >&2; exit 1; }

# 与 ci/install-android-toolchain.sh 的 tree_sha256 必须逐字一致，
# 否则算出的基线与 CI 校验结果对不上。
tree_sha256() {
  tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner --format=gnu \
    -cf - -C "$1" . | sha256sum | cut -d' ' -f1
}

reachable() {
  local code
  code="$(curl -fsSIL --connect-timeout 20 --max-time 60 -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || true)"
  [ "$code" = '200' ]
}

check_sources() {
  local kind dest root urls url failed=0 total=0 ok
  local -a url_list
  while read -r kind dest root urls _; do
    [ "$kind" = 'archive' ] || continue
    total=$((total + 1))
    ok=0
    IFS='|' read -r -a url_list <<< "$urls"
    for url in "${url_list[@]}"; do
      if reachable "$url"; then
        log "可下载  $dest：${url#https://}"
        ok=$((ok + 1))
      else
        log "不可用  $dest：${url#https://}"
      fi
    done
    if [ "$ok" -eq 0 ]; then
      log "无可用源 $dest"
      failed=$((failed + 1))
    fi
  done < <(tr -d '\r' < "$LOCK")
  if [ "$failed" -gt 0 ]; then
    fail "$failed/$total 个归档没有任何可用源；跑一次不带参数的 refresh 修复 JDK，或按手册更换 SDK 源"
  fi
  log "$total 个归档均至少有一个可用源"
}

rewrite_line() {
  local prefix="$1" replacement="$2"
  awk -v p="$prefix" -v r="$replacement" '
    index($0, p) == 1 { print r; done = 1; next }
    { print }
    END { if (!done) exit 1 }
  ' <(tr -d '\r' < "$LOCK") > "$WORK/lock.new" || fail "锁文件里没有可替换的 $prefix 行"
  mv -f -- "$WORK/lock.new" "$LOCK"
}

refresh_jdk() {
  log "查询镜像上的最新 JDK 17 构建"
  local name
  name="$(curl -fsSL --connect-timeout 20 --max-time 120 "$JDK_INDEX" \
    | grep -oE 'OpenJDK17U-jdk_x64_linux_hotspot_[0-9._]+\.tar\.gz' \
    | sort -uV | tail -1)"
  [ -n "$name" ] || fail "镜像目录里没有找到 JDK 归档：$JDK_INDEX"

  local old_url
  old_url="$(awk '$1 == "archive" && $2 == "jdk" { print $4 }' "$LOCK" | cut -d'|' -f1)"
  if [ "${old_url##*/}" = "$name" ]; then
    log "锁内 JDK 已是镜像上的最新构建：$name"
  fi
  # Adoptium 将文件名中的版本 17.0.x_y 发布在 jdk-17.0.x+y 标签下。
  local version="${name#OpenJDK17U-jdk_x64_linux_hotspot_}"
  version="${version%.tar.gz}"
  local upstream="https://github.com/adoptium/temurin17-binaries/releases/download/jdk-${version/_/%2B}"
  local -a sources=()
  local mirror
  for mirror in "$upstream" "${JDK_MIRRORS[@]}"; do
    if reachable "$mirror/$name"; then
      sources+=("$mirror/$name")
    else
      log "跳过不可用镜像：${mirror#https://}"
    fi
  done
  [ "${#sources[@]}" -gt 0 ] || fail "没有镜像提供 $name"

  log "下载 ${sources[0]}"
  curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 900 \
    -o "$WORK/$name" "${sources[0]}" || fail "下载失败：$name"
  local sha
  sha="$(sha256sum < "$WORK/$name" | cut -d' ' -f1)"
  log "SHA-256 $sha"

  mkdir -p "$WORK/jdk"
  tar -xzf "$WORK/$name" --strip-components=1 -C "$WORK/jdk" || fail "解包失败：$name"
  [ -x "$WORK/jdk/bin/java" ] || fail "解包后缺少 bin/java：$name"
  local tree
  tree="$(tree_sha256 "$WORK/jdk")"
  log "整树基线 $tree"

  local joined
  joined="$(printf '%s|' "${sources[@]}")"
  joined="${joined%|}"
  rewrite_line 'archive jdk ' "archive jdk - $joined $sha"
  rewrite_line 'tree jdk ' "tree jdk $tree"
  log "已更新锁文件：$name"
}

[ -f "$LOCK" ] || fail "缺少锁文件：$LOCK"
[ "$(uname -s)" = 'Linux' ] || fail "需要 GNU tar 与 sha256sum，请在 Linux 或容器内运行（见脚本头部）"

case "${1:-}" in
  --check) check_sources ;;
  '') refresh_jdk ;;
  *) fail '未知参数（只支持 --check）' ;;
esac

log '后续步骤：npm run test:tooling && git diff -- ci/android-toolchain.lock'
log '镜像轮换后先跑一次 app:toolchain-cold，确认冷启动能从锁内源装出工具链'
