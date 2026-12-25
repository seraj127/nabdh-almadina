#!/usr/bin/env bash
# routine_recon.sh — المطابقة الدورية للدفعات (نبض المدينة)
# تقرير فقط: لا تعدّل أي سجل مالي مهما كانت النتيجة.
set -u
BASE=/home/z/my-project
CODE_URL=http://127.0.0.1:3000/
SCHED_URL=http://127.0.0.1:3004/health
RECON_URL=http://127.0.0.1:3000/api/admin/payments/reconcile

get_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$1" 2>/dev/null; }

# ---- (1) خادم التطوير على 3000 ----
c=$(get_code "$CODE_URL")
echo "STEP1 initial=$c"
if [ "$c" = "000" ] || [ "$c" = "500" ]; then
  echo "STEP1 restarting dev server (was $c)"
  pkill -f "next dev" 2>/dev/null; pkill -f "next-server" 2>/dev/null; pkill -f "bun run dev" 2>/dev/null
  sleep 2
  ( cd "$BASE" && setsid nohup bun run dev > dev.log 2>&1 & )
  i=0
  for i in $(seq 1 50); do
    sleep 3
    c=$(get_code "$CODE_URL")
    case "$c" in 200|302|307) break;; esac
  done
fi
echo "STEP1 final=$c polls=${i:-0}"
if [ "$c" = "000" ] || [ "$c" = "500" ]; then
  echo "STEP1 dev.log tail:"
  tail -n 15 "$BASE/dev.log" 2>/dev/null || echo "(no dev.log)"
fi

# ---- (2) خدمة recon-scheduler على 3004 ----
h=$(curl -s --max-time 8 "$SCHED_URL" 2>/dev/null || echo "")
echo "STEP2 initial=$h"
if [ -z "$h" ]; then
  echo "STEP2 starting recon-scheduler"
  ( cd "$BASE/mini-services/recon-scheduler" && setsid nohup bun run dev > /dev/null 2>&1 & )
  sleep 5
  h=$(curl -s --max-time 8 "$SCHED_URL" 2>/dev/null || echo "")
fi
echo "STEP2 final=$h"

# ---- (3) تنفيذ المطابقة (قراءة فقط) ----
resp=$(curl -s -w $'\n%{http_code}' --max-time 180 -X POST "$RECON_URL" -H 'x-recon-token: dev-internal-recon-token' 2>/dev/null)
http=$(printf '%s' "$resp" | tail -n 1)
body=$(printf '%s' "$resp" | sed '$d')
echo "STEP3 http=$http"
echo "STEP3 body:"
echo "$body" | python3 -m json.tool 2>/dev/null || echo "$body"
