#!/usr/bin/env bash
# 为运行时账号补齐表级授权（重建库或新增迁移后必须执行）。
#
# 背景：运行时账号按最小权限逐表授权。`DROP DATABASE` 之后旧表的表级授权会随表消失，
# 新迁移建出的表更是从未授权；缺少授权时接口返回 503，日志里是
# `code=P2039, driver=1142`（MySQL command denied），而不是明显的权限错误。
#
# 用法（在目标主机上以 root 执行）：
#   ./grant-runtime.sh <库名> <运行时账号> <socket 路径> [mysql 客户端路径]
# 例：
#   ./grant-runtime.sh campus_ledger_test campus_ledger_runtime /run/campus-ledger-test-mysql/mysql.sock
#
# 只补「当前完全没有表级授权」的表，不动已有授权，因此可重复执行。
# 特殊表按各 runbook 的最小权限口径处理，见下方 case 分支。
set -euo pipefail

DB=${1:?缺少库名}
RUNTIME_USER=${2:?缺少运行时账号}
SOCK=${3:?缺少 mysql socket 路径}
MYSQL=${4:-/opt/mysql/mysql-8.4.11-linux-glibc2.28-x86_64-minimal/bin/mysql}
HOST_PART='127.0.0.1'

if [[ ! "$DB" =~ ^[a-z][a-z0-9_]*$ ]] || [[ ! "$RUNTIME_USER" =~ ^[a-z][a-z0-9_]*$ ]]; then
  echo "库名或账号名不合法" >&2
  exit 1
fi

q() { "$MYSQL" --socket="$SOCK" -uroot -N -e "$1"; }

TABLES=$(q "SELECT TABLE_NAME FROM information_schema.TABLES
  WHERE TABLE_SCHEMA='$DB' AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME")
GRANTED=$(q "SHOW GRANTS FOR '$RUNTIME_USER'@'$HOST_PART'" \
  | grep -oE "ON \`$DB\`\.\`[^\`]+\`" | sed -E 's/.*`\.`(.*)`/\1/' || true)

missing=0
for t in $TABLES; do
  if echo "$GRANTED" | grep -qx "$t"; then continue; fi
  missing=$((missing + 1))
  case "$t" in
    # 受控备份与账户导出：权限表只读；任务表可增改查；审计表只能追加。
    admin_backup_permissions) P="SELECT" ;;
    backup_jobs|account_export_jobs) P="SELECT, INSERT, UPDATE" ;;
    backup_export_audits) P="SELECT, INSERT" ;;
    # 签到积分：流水表只允许追加，禁止更新与删除。
    point_entries) P="SELECT, INSERT" ;;
    *) P="SELECT, INSERT, UPDATE, DELETE" ;;
  esac
  q "GRANT $P ON \`$DB\`.\`$t\` TO '$RUNTIME_USER'@'$HOST_PART'"
  echo "granted $t: $P"
done

echo "缺授权表 $missing 张，已全部补齐（库 $DB，账号 $RUNTIME_USER）"
