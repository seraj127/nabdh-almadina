/**
 * recon-scheduler — دورية مطابقة الدفعات (mini-service، منفذ 3004).
 *
 * كل 15 دقيقة: استدعاء GET /api/admin/payments/reconcile على خادم Next
 * (http://127.0.0.1:3000) برمز داخلي، وطباعة ملخص في السجل.
 *
 * [إصلاحات تنفيذية — أمر المالك «ابدأ تنفيذ كل الاصلاحات الآن»]
 *  - E-12: /run و /last كانتا مكشوفتين عبر البوابة (?XTransformPort) بلا مصادقة
 *    — تتطلبان الآن رأس x-recon-token مطابقاً. /health يبقى عاماً (تفحصه
 *    المهمة المجدولة Job 575868) لكنه يعرض ملخص حالة فقط، لا تقريراً كاملاً.
 *  - M-06: كل دورة (نجاحاً أو فشلاً) تُكتب في ملف مستقل ضمن
 *    reports/recon-cycles/ بنموذج حالات صريح:
 *      CYCLE_OK | CYCLE_DEGRADED | CYCLE_NOT_APPLICABLE | CYCLE_FAILED(phase)
 *    لا مزيد من الفشل الصامت: فشل الاتصال/الاستجابة/التحليل/الكتابة يسجَّل
 *    كدورة موثقة مثل أي دورة ناجحة.
 *  - M-05: كل دورة توثّق PID ووقت بدء العملية (starttime من /proc/self/stat)
 *    كدليل مساعد على هوية العملية التي أنتجت الملف.
 *  - M-18: ملفات الدورات سجل رصد فقط ولا تُعد دليل استرداد؛ الخدمة كشف لا
 *    إصلاح — لا تعدل أي سجل مالي مهما كانت النتيجة.
 *  - E-14: بقي المجدول على 3004 (متسقاً مع Job 575868)؛ sync-service انتقل
 *    إلى 3005 — المرجع الوحيد: config/ports.json.
 *  - التدوير: يُحتفظ بآخر 96 ملف دورة (~24 ساعة) ثم يُحذف الأقدم.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

// ── محمّل بيئة صريح ─────────────────────────────────────────────────
// تعمل تحت bun من مجلدها — bun يحمّل .env من CWD فقط (مجلد الخدمة)،
// فنقرأ .env من جذر المشروع يدوياً بلا طغيان على قيم البيئة الموجودة.
function loadProjectEnv(): void {
  const candidates = [process.env.RECON_ENV_FILE, '/home/z/my-project/.env']
  for (const envPath of candidates) {
    if (!envPath || !existsSync(envPath)) continue
    for (const line of readFileSync(envPath, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const key = trimmed.slice(0, eq).trim()
      const value = trimmed.slice(eq + 1).trim()
      if (process.env[key] === undefined || process.env[key] === '') {
        process.env[key] = value
      }
    }
    break
  }
}
loadProjectEnv()

const PORT = Number(process.env.RECON_PORT ?? 3004)
const NEXT_BASE = process.env.NEXT_BASE ?? 'http://127.0.0.1:3000'
const INTERNAL_TOKEN = process.env.RECON_INTERNAL_TOKEN ?? 'dev-internal-recon-token'
const INTERVAL_MS = Number(process.env.RECON_INTERVAL_MS ?? 15 * 60 * 1000)
const REPORTS_DIR = process.env.RECON_REPORTS_DIR ?? '/home/z/my-project/reports/recon-cycles'
const KEEP_CYCLES = Number(process.env.RECON_KEEP_CYCLES ?? 96)
const RECON_DISABLED = process.env.RECON_DISABLED === '1'

interface ReconciliationReport {
  checkedAt: string;
  checkedOrders: number;
  findings: Array<{ severity: string; code: string; orderId?: string; detail: string }>;
  totals: Record<string, number>;
}

// ── نموذج حالات الدورة (M-06) ──────────────────────────────────────
type CyclePhase = 'connect' | 'http' | 'parse' | 'write'
type CycleStatus = 'CYCLE_OK' | 'CYCLE_DEGRADED' | 'CYCLE_NOT_APPLICABLE' | 'CYCLE_FAILED'

interface CycleSummary {
  checkedAt: string;
  checkedOrders: number;
  errors: number;
  warnings: number;
  infos: number;
}

interface CycleRecord {
  cycleId: string;
  service: 'recon-scheduler';
  trigger: 'timer' | 'manual';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: CycleStatus;
  phase?: CyclePhase;
  httpStatus?: number;
  lastError?: string | null;
  pid: number;
  processStarttime: string | null;
  summary?: CycleSummary | null;
  report?: ReconciliationReport | null;
}

// ── دليل M-05: PID + starttime ─────────────────────────────────────
const PID = process.pid

function readProcessStarttime(): { iso: string | null; ticks: number | null } {
  try {
    const raw = readFileSync('/proc/self/stat', 'utf8')
    // الحقل (comm) قد يحوي فراغات — نقطع بعد آخر قوس
    const afterComm = raw.slice(raw.lastIndexOf(')') + 2)
    const fields = afterComm.split(' ')
    const ticks = Number(fields[22 - 3]) // starttime = الحقل 22 (1-based)
    if (!Number.isFinite(ticks)) return { iso: null, ticks: null }
    const uptimeSec = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0])
    if (!Number.isFinite(uptimeSec)) return { iso: null, ticks }
    const hz = 100
    const startedAtEpochSec = Date.now() / 1000 - uptimeSec + ticks / hz
    return { iso: new Date(startedAtEpochSec * 1000).toISOString(), ticks }
  } catch {
    return { iso: null, ticks: null }
  }
}

const STARTTIME = readProcessStarttime()

// ── طبقة استمرارية التقارير (كانت ذاكرة فقط) ────────────────────────
function cycleFileName(startedAtIso: string): string {
  return `cycle-${startedAtIso.replace(/[:.]/g, '-')}.json`
}

function writeCycleFile(record: CycleRecord): string {
  mkdirSync(REPORTS_DIR, { recursive: true })
  const finalPath = join(REPORTS_DIR, cycleFileName(record.startedAt))
  const tmpPath = finalPath + '.tmp'
  writeFileSync(tmpPath, JSON.stringify(record, null, 2))
  renameSync(tmpPath, finalPath) // كتابة ذرّية — لا ملفات نصف مكتوبة
  return finalPath
}

function pruneOldCycles(): void {
  try {
    const files = readdirSync(REPORTS_DIR)
      .filter((f) => f.startsWith('cycle-') && f.endsWith('.json'))
      .sort() // أسماء ISO تُرتّب زمنياً
    while (files.length > KEEP_CYCLES) {
      const oldest = files.shift()
      if (oldest) unlinkSync(join(REPORTS_DIR, oldest))
    }
  } catch {
    /* التدوير أفضل جهد */
  }
}

function readNewestCycleFile(): CycleRecord | null {
  try {
    const files = readdirSync(REPORTS_DIR)
      .filter((f) => f.startsWith('cycle-') && f.endsWith('.json'))
      .sort()
    if (files.length === 0) return null
    return JSON.parse(readFileSync(join(REPORTS_DIR, files[files.length - 1]), 'utf8')) as CycleRecord
  } catch {
    return null
  }
}

let lastCycle: CycleRecord | null = null
let busy = false

function summarize(report: ReconciliationReport): CycleSummary {
  const errors = report.findings.filter((f) => f.severity === 'error').length
  const warnings = report.findings.filter((f) => f.severity === 'warning').length
  const infos = report.findings.filter((f) => f.severity === 'info').length
  return {
    checkedAt: report.checkedAt,
    checkedOrders: report.checkedOrders,
    errors,
    warnings,
    infos,
  }
}

async function runReconciliation(trigger: 'timer' | 'manual'): Promise<CycleRecord> {
  const startedAt = new Date()
  const record: CycleRecord = {
    cycleId: `cycle-${startedAt.toISOString().replace(/[:.]/g, '-')}`,
    service: 'recon-scheduler',
    trigger,
    startedAt: startedAt.toISOString(),
    finishedAt: '',
    durationMs: 0,
    status: 'CYCLE_FAILED',
    lastError: null,
    pid: PID,
    processStarttime: STARTTIME.iso,
    summary: null,
    report: null,
  }

  if (RECON_DISABLED) {
    record.status = 'CYCLE_NOT_APPLICABLE'
    record.lastError = 'RECON_DISABLED=1 — دورات المطابقة موقوفة بمتغير بيئة صريح'
    const finishedAt = new Date()
    record.finishedAt = finishedAt.toISOString()
    record.durationMs = finishedAt.getTime() - startedAt.getTime()
    try {
      writeCycleFile(record)
    } catch {
      /* أفضل جهد */
    }
    lastCycle = record
    console.log(`[${record.startedAt}] cycle NOT_APPLICABLE (RECON_DISABLED=1)`)
    return record
  }

  try {
    const res = await fetch(`${NEXT_BASE}/api/admin/payments/reconcile`, {
      headers: { 'x-recon-token': INTERNAL_TOKEN },
    })
    record.httpStatus = res.status
    if (!res.ok) {
      record.status = 'CYCLE_FAILED'
      record.phase = 'http'
      record.lastError = `HTTP ${res.status}`
      console.log(`[${record.startedAt}] reconcile failed: HTTP ${res.status}`)
    } else {
      let report: ReconciliationReport
      try {
        report = (await res.json()) as ReconciliationReport
      } catch (e) {
        record.status = 'CYCLE_FAILED'
        record.phase = 'parse'
        record.lastError = `response parse failed: ${e instanceof Error ? e.message : String(e)}`
        console.log(`[${record.startedAt}] reconcile parse failed: ${record.lastError}`)
        throw new Error(record.lastError)
      }
      record.report = report
      record.summary = summarize(report)
      const hasErrors = record.summary.errors > 0
      record.status = hasErrors ? 'CYCLE_DEGRADED' : 'CYCLE_OK'
      console.log(
        `[${record.startedAt}] reconcile ${record.status} — orders=${report.checkedOrders} findings: ` +
        `${record.summary.errors} errors / ${record.summary.warnings} warnings / ${record.summary.infos} info`
      )
      for (const f of report.findings.filter((x) => x.severity === 'error')) {
        console.log(`  [ERROR] ${f.code} order=${f.orderId ?? '-'}: ${f.detail}`)
      }
    }
  } catch (e) {
    if (record.status !== 'CYCLE_FAILED') {
      record.status = 'CYCLE_FAILED'
      record.phase = 'connect'
      record.lastError = e instanceof Error ? e.message : String(e)
      console.log(`[${record.startedAt}] reconcile unreachable: ${record.lastError}`)
    }
  }

  const finishedAt = new Date()
  record.finishedAt = finishedAt.toISOString()
  record.durationMs = finishedAt.getTime() - startedAt.getTime()

  // الكتابة جزء من الدورة: فشلها يُسجَّل (FAILED/write) لا يُخفى
  try {
    const path = writeCycleFile(record)
    console.log(`[${record.finishedAt}] cycle file → ${path} (status=${record.status})`)
  } catch (e) {
    record.status = 'CYCLE_FAILED'
    record.phase = 'write'
    record.lastError = record.lastError ?? (e instanceof Error ? e.message : String(e))
    console.error(`[${record.finishedAt}] FAILED to persist cycle file: ${record.lastError}`)
  }

  lastCycle = record
  pruneOldCycles()
  return record
}

function cycleBrief(record: CycleRecord | null): Record<string, unknown> {
  if (!record) return null
  return {
    cycleId: record.cycleId,
    status: record.status,
    phase: record.phase ?? null,
    trigger: record.trigger,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.durationMs,
    httpStatus: record.httpStatus ?? null,
    lastError: record.lastError ?? null,
    summary: record.summary ?? null,
  }
}

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url)

    // /health عام (Job 575868 يفحصه) — ملخص فقط، بلا تقرير كامل ولا تشغيل
    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        service: 'recon-scheduler',
        intervalMs: INTERVAL_MS,
        disabled: RECON_DISABLED,
        pid: PID,
        processStarttime: STARTTIME.iso,
        reportsDir: REPORTS_DIR,
        keepCycles: KEEP_CYCLES,
        lastCycle: cycleBrief(lastCycle ?? readNewestCycleFile()),
      })
    }

    // E-12: كل ما عداه يتطلب الرمز الداخلي
    const token = req.headers.get('x-recon-token')
    if (!token || token !== INTERNAL_TOKEN) {
      return Response.json({ error: 'unauthorized: x-recon-token header required' }, { status: 401 })
    }

    if (url.pathname === '/run' && (req.method === 'POST' || req.method === 'GET')) {
      if (busy) {
        return Response.json({ ran: false, reason: 'cycle already in progress' }, { status: 409 })
      }
      busy = true
      try {
        const record = await runReconciliation('manual')
        return Response.json({ ran: true, ...record })
      } finally {
        busy = false
      }
    }

    if (url.pathname === '/last') {
      const fromDisk = lastCycle === null
      const record = lastCycle ?? readNewestCycleFile()
      return Response.json({ source: record ? (fromDisk ? 'disk' : 'memory') : 'none', lastCycle: record })
    }

    return new Response('not found', { status: 404 })
  },
})

console.log(
  `recon-scheduler listening on :${PORT} (every ${INTERVAL_MS / 1000}s) — ` +
  `cycles → ${REPORTS_DIR} (keep ${KEEP_CYCLES}, model: CYCLE_OK/DEGRADED/NOT_APPLICABLE/FAILED(phase))`
)

// أول تشغيل بعد 10 ثوانٍ (يتيح لخادم Next الإقلاع)، ثم دورية ثابتة بلا تراكب.
function triggerTimerCycle(): void {
  if (busy) {
    console.log(`[${new Date().toISOString()}] cycle skipped: previous cycle still running`)
    return
  }
  busy = true
  runReconciliation('timer').finally(() => {
    busy = false
  })
}

setTimeout(triggerTimerCycle, 10_000)
setInterval(triggerTimerCycle, INTERVAL_MS)
