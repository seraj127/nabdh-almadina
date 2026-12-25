#!/bin/bash

set -euo pipefail

PROJECT_DIR="${PROJECT_DIR:-/home/z/my-project}"
BUILD_DIR="${BUILD_DIR:?BUILD_DIR is required}"
SOURCE_DB_DIR="$PROJECT_DIR/db"
SOURCE_DB_PATH="$SOURCE_DB_DIR/custom.db"
TARGET_DB_DIR="$BUILD_DIR/db"
TARGET_DB_PATH="$TARGET_DB_DIR/custom.db"

# ── حواجز R-16/E-21 (نقطة الاستدعاء الثانية لـ db:push) ──────────────
# هذا المسار يصنع منتج بناء SQLite محلي فقط — لا يلمس مصدر حقيقة الإنتاج:
# 1) وجود SUPABASE_DATABASE_URL = تكوين متناقض → فشل فوري صريح.
if [ -n "${SUPABASE_DATABASE_URL:-}" ]; then
    echo "❌ database-runtime-build.sh: SUPABASE_DATABASE_URL is set — this path builds a local sqlite artifact only. Unset it or use the owner-approved db:push:supabase barrier." >&2
    exit 1
fi
# 2) أي DATABASE_URL بيئي يجب أن يكون ملفاً محلياً — لا افتراضات.
case "${DATABASE_URL:-}" in
    ""|file:/*) ;;
    *) echo "❌ database-runtime-build.sh: ambient DATABASE_URL must be a file: URL (got: ${DATABASE_URL%%/*}...)" >&2; exit 1 ;;
esac
# 3) هدف الدفع يجب أن يكون مساراً مطلقاً داخل BUILD_DIR.
case "$TARGET_DB_PATH" in
    "$BUILD_DIR"/*) ;;
    *) echo "❌ database-runtime-build.sh: TARGET_DB_PATH must be an absolute path inside BUILD_DIR (got: $TARGET_DB_PATH)" >&2; exit 1 ;;
esac

mkdir -p "$TARGET_DB_DIR"

if [ -f "$SOURCE_DB_PATH" ]; then
    echo "🗄️  复制 Preview 数据库到构建产物..."
    cp -a "$SOURCE_DB_DIR/." "$TARGET_DB_DIR/"
else
    echo "ℹ️  未找到 Preview 数据库 db/custom.db，将初始化空的生产数据库"
fi

echo "🗄️  同步构建产物中的数据库结构..."
(
    cd "$PROJECT_DIR"
    DATABASE_URL="file:$TARGET_DB_PATH" bun run db:push
)

if [ ! -f "$TARGET_DB_PATH" ]; then
    echo "❌ 数据库初始化命令执行成功，但未生成 $TARGET_DB_PATH"
    exit 1
fi

echo "✅ 构建产物数据库已准备完成"
ls -lah "$TARGET_DB_DIR"
