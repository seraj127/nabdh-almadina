#!/bin/bash
# ============================================================
# v511-sandbox/run_all.sh — خط التشغيل الكامل (idempotent)
# 1) تجهيز PG المدمج  2) تثبيت عميل pg عند الحاجة
# 3) إنشاء قاعدة الاختبار  4) تنفيذ نصوص v5.11 بالترتيب
# ============================================================
set -e
SANDBOX="/home/z/my-project/v511-sandbox"

bash "$SANDBOX/pgeng/setup.sh"

cd "$SANDBOX/tool"
if [ ! -d node_modules/pg ]; then
  echo "[run_all] installing pg client ..."
  bun add pg >/dev/null 2>&1
fi

echo "[run_all] ensuring database nabdh_v511 ..."
bun run db_setup.ts

for f in 00_schema 10_gates 30_imm 20_ops 40_secdef 50_integrity; do
  echo "[run_all] === $f.sql ==="
  bun run run_sql.ts exec "$SANDBOX/pg/$f.sql" 2>&1 | tail -3
done

echo "[run_all] DONE"
