/**
 * dev-watchdog — مراقب خادم Next.js dev (الهدف :3000) ومنفذ الحالة :3199.
 *
 * [التسمية E-20 — توضيح ملزم]
 * «dev-watchdog» هو الاسم الوحيد المعتمد لهذه الخدمة، ودورها المعلن:
 * liveness restarter — مُحيي عملية الخادم عند غياب الاستجابة كلياً فقط.
 * مراقبة الجاهزية والاعتماديات (readiness/dependency v2 أدناه) مدمجة في
 * نفس العملية عمداً — لا يُنشأ كيان ثانٍ يحمل اسم watchdog، فينحسم التضارب
 * الذي وثّقه E-20: المرجع الوحيد للمنافذ والأدوار هو config/ports.json.
 *
 * [v2 — M-10/M-14: فصل ثلاثة مفاهيم كانت مدموجة صامتة]
 *  - Liveness:   هل يستجيب خادم Next إطلاقاً (أي كود HTTP)؟
 *                 غيابه وحده هو ما يستوجب إعادة التشغيل (بعد فشلين متتاليين).
 *  - Readiness:  هل الاستجابة سليمة (<400)؟ فشلها حالة DEGRADED تُسجَّل
 *                 صاخبة في السجل و /status — ولا إعادة تشغيل (إعادة تشغيل
 *                 خادم يعيد 500 لن تصلح خطأ تطبيق؛ وصمتُ v1 عن 299× HTTP 500
 *                 كان عين «الفشل الصامت بلا إنذار» في المراجعة السابعة).
 *  - Dependency: هل ملف قاعدة SQLite المحلية موجود وغير صفري؟ (فحص قراءة).
 */
import { createServer } from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, readFileSync, statSync } from 'node:fs'

const PROJECT_DIR = '/home/z/my-project'
const LOG = `${PROJECT_DIR}/.zscripts/watchdog.log`
const HEALTH_PORT = 3199
const CHECK_INTERVAL_MS = 10_000
const CHECK_TIMEOUT_MS = 5_000
const FAILURES_BEFORE_RESTART = 2
const RESTART_COOLDOWN_MS = 30_000
const DEGRADED_LOG_EVERY = 30 // تسجيل دوري كل ~5 دقائق أثناء استمرار DEGRADED

const WATCHDOG_PID = process.pid

function readProcessStarttime(): string | null {
  try {
    const raw = readFileSync('/proc/self/stat', 'utf8')
    const afterComm = raw.slice(raw.lastIndexOf(')') + 2)
    const ticks = Number(afterComm.split(' ')[19]) // الحقل 22 (1-based)
    if (!Number.isFinite(ticks)) return null
    const uptimeSec = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0])
    if (!Number.isFinite(uptimeSec)) return null
    return new Date((Date.now() / 1000 - uptimeSec + ticks / 100) * 1000).toISOString()
  } catch {
    return null
  }
}
const WATCHDOG_STARTTIME = readProcessStarttime()

let consecutiveLivenessFailures = 0
let consecutiveReadinessFailures = 0
let lastRestartAt = 0
let restarts = 0
let child: ChildProcess | null = null

interface LastCheck {
  at: string
  liveness: 'up' | 'down'
  readiness: 'ready' | 'degraded' | 'unknown'
  httpStatus: number
  dependency: { ok: boolean; dbPath: string; sizeBytes: number | null }
}
let lastCheck: LastCheck | null = null

function log(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  try {
    appendFileSync(LOG, line)
  } catch {
    /* السجل أفضل جهد */
  }
  console.log(line.trim())
}

// ── Liveness + Readiness: طلب واحد يفرّق بين الحياتين ───────────────
async function probe(): Promise<{ liveness: 'up' | 'down'; readiness: 'ready' | 'degraded' | 'unknown'; httpStatus: number }> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
    const res = await fetch('http://localhost:3000', {
      signal: controller.signal,
      headers: { 'user-agent': 'nabd-dev-watchdog' },
    })
    clearTimeout(timer)
    return {
      liveness: 'up',
      readiness: res.status < 400 ? 'ready' : 'degraded',
      httpStatus: res.status,
    }
  } catch {
    return { liveness: 'down', readiness: 'unknown', httpStatus: 0 }
  }
}

// ── Dependency: فحص قراءة فقط لملف قاعدة SQLite المحلية ────────────
function checkDependency(): { ok: boolean; dbPath: string; sizeBytes: number | null } {
  const url = process.env.DATABASE_URL
  const dbPath = url && url.startsWith('file:') ? url.slice('file:'.length) : `${PROJECT_DIR}/db/custom.db`
  try {
    const st = statSync(dbPath)
    return { ok: st.size > 0, dbPath, sizeBytes: st.size }
  } catch {
    return { ok: false, dbPath, sizeBytes: null }
  }
}

function startServer(reason: string) {
  const now = Date.now()
  if (now - lastRestartAt < RESTART_COOLDOWN_MS) {
    log(`restart skipped (cooldown): ${reason}`)
    return
  }
  if (child && child.exitCode === null) {
    log(`restart skipped (child already running): ${reason}`)
    return
  }
  lastRestartAt = now
  restarts += 1
  log(`starting dev server (${reason}) — restart #${restarts}`)
  child = spawn('bun', ['run', 'dev'], {
    cwd: PROJECT_DIR,
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  })
  child.on('exit', (code, signal) => {
    log(`dev server exited (code=${code ?? 'null'} signal=${signal ?? 'none'})`)
    child = null
  })
  child.unref()
}

async function tick() {
  const probeResult = await probe()
  const dependency = checkDependency()
  lastCheck = {
    at: new Date().toISOString(),
    ...probeResult,
    dependency,
  }

  if (probeResult.liveness === 'up') {
    consecutiveLivenessFailures = 0

    if (probeResult.readiness === 'degraded') {
      consecutiveReadinessFailures += 1
      const first = consecutiveReadinessFailures === 1
      const periodic = consecutiveReadinessFailures % DEGRADED_LOG_EVERY === 0
      if (first) {
        log(
          `DEGRADED: Next is alive but responding HTTP ${probeResult.httpStatus} (not 2xx/3xx) — ` +
          `NOT restarting (app-level failure; restart would mask it). Will re-log every ${DEGRADED_LOG_EVERY} checks.`
        )
      } else if (periodic) {
        log(`DEGRADED persists: HTTP ${probeResult.httpStatus}, ${consecutiveReadinessFailures} consecutive checks`)
      }
    } else if (probeResult.readiness === 'ready' && consecutiveReadinessFailures > 0) {
      log(`readiness RECOVERED after ${consecutiveReadinessFailures} degraded checks`)
      consecutiveReadinessFailures = 0
    }

    if (!dependency.ok) {
      log(`DEPENDENCY ALERT: local sqlite database missing/empty: ${dependency.dbPath} (size=${dependency.sizeBytes ?? 'null'})`)
    }
    return
  }

  consecutiveLivenessFailures += 1
  log(`liveness check failed (${consecutiveLivenessFailures}/${FAILURES_BEFORE_RESTART})`)
  if (consecutiveLivenessFailures >= FAILURES_BEFORE_RESTART) {
    consecutiveLivenessFailures = 0
    startServer('server unreachable')
  }
}

const healthServer = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
  res.end(
    JSON.stringify({
      service: 'dev-watchdog',
      role: 'next-liveness-restarter', // E-20: الاسم والدور المعلنان الوحيدان
      namingNote: 'dev-watchdog هو الكيان الوحيد المسمى watchdog؛ مراقبة readiness/dependency مدمجة هنا',
      target: 'http://localhost:3000',
      pid: WATCHDOG_PID,
      processStarttime: WATCHDOG_STARTTIME,
      liveness: lastCheck?.liveness ?? 'unknown',
      readiness: lastCheck?.readiness ?? 'unknown',
      httpStatus: lastCheck?.httpStatus ?? null,
      dependency: lastCheck?.dependency ?? null,
      consecutiveReadinessFailures,
      restarts,
      lastRestartAt: lastRestartAt ? new Date(lastRestartAt).toISOString() : null,
      lastCheckAt: lastCheck?.at ?? null,
      uptimeSeconds: Math.round(process.uptime()),
    })
  )
})

healthServer.listen(HEALTH_PORT, () => {
  log(`watchdog listening on :${HEALTH_PORT}, checking :3000 every ${CHECK_INTERVAL_MS / 1000}s`)
})

// فحص بعد فترة سماح عند الإقلاع (أول ترجمة لـ Next.js قد تستغرق ~30 ثانية) ثم دوري
const BOOT_GRACE_MS = 45_000
log(`boot grace period: ${BOOT_GRACE_MS / 1000}s before first health check`)
setTimeout(() => {
  void tick()
  setInterval(() => void tick(), CHECK_INTERVAL_MS)
}, BOOT_GRACE_MS)

process.on('SIGTERM', () => {
  log('watchdog stopping')
  healthServer.close(() => process.exit(0))
})
