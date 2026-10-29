#!/usr/bin/env bash
# T-14 备份/恢复演练（AC-112 局部交付）：
#   源库 pg_dump（一致性快照）→ AES-256 加密 → 隔离库恢复 → 行数/资金/摘要/文件引用全量校验。
#
# 安全说明：
#   - 只读源库；只写入隔离库（默认 jiayi_restore_drill），不触碰源库数据。
#   - 演练密钥默认 infra/.backup-drill.key（已 gitignore；仅本地演练，生产密钥托管属 T-16 运维事项）。
#   - 对象存储（server/var/uploads）不在 pg_dump 内：本脚本校验「恢复库引用 → 本地对象目录」可达性；
#     生产须对对象存储单独备份（T-16）。
#
# 用法（在仓库根目录执行）：
#   bash infra/backup-restore-drill.sh
# 可覆盖环境变量：CONTAINER SRC_DB RESTORE_DB UPLOAD_DIR KEY_FILE WORK_DIR
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

CONTAINER="${CONTAINER:-jiayi-postgres}"
SRC_DB="${SRC_DB:-jiayi}"
RESTORE_DB="${RESTORE_DB:-jiayi_restore_drill}"
UPLOAD_DIR="${UPLOAD_DIR:-server/var/uploads}"
KEY_FILE="${KEY_FILE:-infra/.backup-drill.key}"
WORK_DIR="${WORK_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/jiayi-drill.XXXXXX")}"

log() { printf '[drill] %s\n' "$*"; }
q() { docker exec "$CONTAINER" psql -U jiayi -d "$1" -At -v ON_ERROR_STOP=1 -c "$2"; }

# 0) 演练密钥（本地专用）
if [ ! -f "$KEY_FILE" ]; then
  umask 077
  openssl rand -hex 32 > "$KEY_FILE"
  log "已生成演练密钥 ${KEY_FILE}（本地专用，勿用于生产）"
fi

# 1) 备份（pg_dump 取 MVCC 一致性快照）
T0=$(date +%s)
docker exec "$CONTAINER" pg_dump -U jiayi -d "$SRC_DB" -Fc > "$WORK_DIR/source.dump"
T_DUMP=$(( $(date +%s) - T0 ))
log "pg_dump 完成：$(du -h "$WORK_DIR/source.dump" | cut -f1)，耗时 ${T_DUMP}s"

# 2) 加密（AES-256-CBC + PBKDF2；生产应使用托管密钥/KMS）
T0=$(date +%s)
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -in "$WORK_DIR/source.dump" -out "$WORK_DIR/source.dump.enc" -pass "file:$KEY_FILE"
T_ENC=$(( $(date +%s) - T0 ))
log "加密完成：$(du -h "$WORK_DIR/source.dump.enc" | cut -f1)，耗时 ${T_ENC}s"

# 3) 解密回读校验（防密钥/文件损坏）
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in "$WORK_DIR/source.dump.enc" -out "$WORK_DIR/decrypted.dump" -pass "file:$KEY_FILE"
cmp "$WORK_DIR/source.dump" "$WORK_DIR/decrypted.dump"
log "解密回读校验通过（与原始备份逐字节一致）"

# 4) 重建隔离恢复库
docker exec "$CONTAINER" psql -U jiayi -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS $RESTORE_DB WITH (FORCE);" \
  -c "CREATE DATABASE $RESTORE_DB OWNER jiayi;"
log "隔离库 $RESTORE_DB 已重建"

# 5) 恢复（计时 = 本地 RTO 参考值，容器本地盘非生产 SLA）
T0=$(date +%s)
docker cp "$WORK_DIR/decrypted.dump" "$CONTAINER:/tmp/jiayi-restore.dump" > /dev/null
docker exec "$CONTAINER" pg_restore -U jiayi -d "$RESTORE_DB" --no-owner --no-privileges --exit-on-error /tmp/jiayi-restore.dump
docker exec "$CONTAINER" rm -f /tmp/jiayi-restore.dump
T_RESTORE=$(( $(date +%s) - T0 ))
log "恢复完成，耗时 ${T_RESTORE}s"

# 6) 一致性校验：源库 vs 恢复库
FAIL=0
check_eq() { # 标签 SQL
  local a b
  a=$(q "$SRC_DB" "$2")
  b=$(q "$RESTORE_DB" "$2")
  if [ "$a" = "$b" ]; then
    printf '  ✓ %s：%s\n' "$1" "$a"
  else
    printf '  ✗ %s：源=%s 恢复=%s\n' "$1" "$a" "$b"
    FAIL=1
  fi
}

log "行数与资金校验："
for t in users addresses dresses dress_revisions orders payments refunds fund_allocations \
         fund_components ledger_entries assets notifications audit_logs outbox scheduled_jobs \
         disputes dispute_evidence inspections cleaning_records sessions staff_roles policy_versions; do
  check_eq "行数 $t" "SELECT count(*) FROM $t"
done
check_eq "资金 payments 合计" "SELECT COALESCE(sum(amount_fen),0) FROM payments"
check_eq "资金 allocations 合计" "SELECT COALESCE(sum(amount_fen),0) FROM fund_allocations"
check_eq "资金 refunds 成功合计" "SELECT COALESCE(sum(total_fen),0) FROM refunds WHERE state='SUCCEEDED'"
check_eq "账本借贷平衡" "SELECT CASE WHEN COALESCE(sum(debit_fen),0)=COALESCE(sum(credit_fen),0) THEN 'OK' ELSE 'BROKEN' END FROM ledger_entries"

log "关键摘要校验（顺序化 md5）："
check_eq "摘要 users" "SELECT md5(string_agg(id::text, ',' ORDER BY id)) FROM users"
check_eq "摘要 orders(含状态)" "SELECT md5(string_agg(id::text || ':' || state, ',' ORDER BY id)) FROM orders"
check_eq "摘要 payments(含金额状态)" "SELECT md5(string_agg(id::text || ':' || amount_fen || ':' || state, ',' ORDER BY id)) FROM payments"
check_eq "摘要 allocations" "SELECT md5(string_agg(id::text || ':' || kind || ':' || amount_fen || ':' || state, ',' ORDER BY id)) FROM fund_allocations"
check_eq "摘要 refunds(业务号)" "SELECT md5(string_agg(merchant_refund_no || ':' || state || ':' || total_fen, ',' ORDER BY id)) FROM refunds"
check_eq "摘要 ledger" "SELECT md5(string_agg(id::text || ':' || debit_fen || ':' || credit_fen, ',' ORDER BY id)) FROM ledger_entries"
check_eq "摘要 迁移(id+checksum)序列" "SELECT md5(string_agg(id || ':' || checksum, ',' ORDER BY id)) FROM schema_migrations"

# 7) 文件引用一致性（恢复库引用 → 本地对象目录）
log "文件引用校验（assets.object_key / processed_key → ${UPLOAD_DIR}）："
KEYS="$(q "$RESTORE_DB" "SELECT object_key FROM assets UNION SELECT processed_key FROM assets WHERE processed_key IS NOT NULL")"
TOTAL=0
MISSING=0
while IFS= read -r key; do
  [ -z "$key" ] && continue
  TOTAL=$((TOTAL + 1))
  if [ ! -f "$UPLOAD_DIR/$key" ]; then
    MISSING=$((MISSING + 1))
    [ "$MISSING" -le 5 ] && printf '  ✗ 缺失对象：%s\n' "$key"
  fi
done <<< "$KEYS"
if [ "$MISSING" -eq 0 ]; then
  printf '  ✓ %s 个对象键全部可在本地对象目录解析\n' "$TOTAL"
else
  printf '  ✗ %s/%s 个对象文件缺失\n' "$MISSING" "$TOTAL"
  FAIL=1
fi

# 8) 摘要输出
log "耗时：dump ${T_DUMP}s / 加密 ${T_ENC}s / 恢复 ${T_RESTORE}s；备份文件保留于 $WORK_DIR/source.dump.enc"
log "RPO 参考：恢复点＝本次 dump 快照时刻（之后写入不在备份内）；对象存储须另行备份（生产）"
if [ "$FAIL" -eq 0 ]; then
  log "演练通过：全部校验一致"
else
  log "演练失败：存在不一致，请勿将备份用于恢复"
  exit 1
fi
log "隔离库保留以便复查：docker exec $CONTAINER psql -U jiayi -d $RESTORE_DB"
