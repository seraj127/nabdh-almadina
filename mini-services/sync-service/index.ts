/**
 * sync-service — خادم WebSocket للمزامنة اللحظية (mini-service، منفذ 3005).
 *
 * [إصلاحات تنفيذية — أمر المالك «ابدأ تنفيذ كل الاصلاحات الآن»]
 *  - E-14: كان الافتراضي `PORT || 3004` — تضارب كامن مع recon-scheduler (3004)
 *    الذي تفحصه المهمة المجدولة Job 575868. الحل: انتقلت هذه الخدمة إلى 3005
 *    (خطوات M-17 الأربع موثقة في config/ports.json)، وبقيت الواجهة الأمامية
 *    متوافقة عبر io('/?XTransformPort=3005') في src/hooks/use-realtime-sync.ts.
 *  - سبب موت الخدمة سابقاً: تعمل تحت tsx من مجلدها فلا ترى .env الخاص بجذر
 *    المشروع → JWT_SECRET مفقود → throw. أضفنا محمّل بيئة صريحاً أدناه.
 */
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { jwtVerify } from 'jose'
import { Server, type Socket } from 'socket.io'

// ── محمّل بيئة صريح ─────────────────────────────────────────────────
// tsx/node لا يحمّلان .env تلقائياً. نقرأ .env من جذر المشروع (أول مسار
// موجود من المرشحين) ولا نطغو أبداً على قيمة موجودة مسبقاً في بيئة العملية.
function loadProjectEnv(): void {
  const candidates = [process.env.SYNC_ENV_FILE, '/home/z/my-project/.env']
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
    break // ملف واحد فقط — .env الجذر هو المصدر المعتمد
  }
}
loadProjectEnv()

const jwtSecret = process.env.JWT_SECRET
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET is required and must be at least 32 characters long')
}

const secret = new TextEncoder().encode(jwtSecret)
const sessionCheckUrl = process.env.SYNC_SESSION_CHECK_URL
if (process.env.NODE_ENV === 'production' && !sessionCheckUrl) {
  throw new Error('SYNC_SESSION_CHECK_URL is required in production for revocation-aware sessions')
}

const isProduction = process.env.NODE_ENV === 'production'
// الإنتاج: قائمة أصول صريحة إلزامية (إغلاق آمن — لا قيمة افتراضية صامتة؛
// القيمة القديمة localhost:3000 كانت ترفض صمتاً كل أصل حقيقي خلف البوابة).
// التطوير/الساندبوكس: نعكس أصل الطلب لأن البوابة تجلب أصل المعاينة العام،
// والمصادقة تبقى بالرمز الموقّع — انعكاس الأصل لا يمنح أي صلاحية بذاته.
const allowedOrigins = (process.env.SYNC_ALLOWED_ORIGINS || process.env.NEXT_PUBLIC_APP_URL || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)
if (isProduction && allowedOrigins.length === 0) {
  throw new Error('SYNC_ALLOWED_ORIGINS must be set in production (fail-safe: refusing to start with no explicit origins)')
}

const httpServer = createServer()
const io = new Server(httpServer, {
  path: '/',
  cors: {
    origin: isProduction ? allowedOrigins : true,
    methods: ['GET', 'POST'],
    credentials: true,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  maxHttpBufferSize: 64 * 1024,
})

type Session = {
  userId: string
  role: string
  platform: 'web' | 'mobile' | 'admin'
  jti: string
}

const connectedUsers = new Map<string, Session>()

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {}
  return Object.fromEntries(header.split(';').flatMap((part) => {
    const index = part.indexOf('=')
    if (index <= 0) return []
    return [[part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]]
  }))
}

function getToken(socket: Socket): string | undefined {
  const authToken = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : undefined
  if (authToken) return authToken
  const cookies = parseCookies(socket.handshake.headers.cookie)
  return cookies.admin_session || cookies.session_token
}

async function verifySessionToken(token: string): Promise<Session | null> {
  try {
    const { payload } = await jwtVerify(token, secret, {
      issuer: 'nabd-al-madina',
      audience: 'nabd-session',
      algorithms: ['HS256'],
    })
    const userId = typeof payload.userId === 'string' ? payload.userId : ''
    const role = typeof payload.role === 'string' ? payload.role : ''
    const platform = payload.platform === 'web' || payload.platform === 'mobile' || payload.platform === 'admin'
      ? payload.platform
      : null
    const jti = typeof payload.jti === 'string' ? payload.jti : ''
    if (!userId || !role || !platform || !jti) return null

    if (sessionCheckUrl) {
      const response = await fetch(sessionCheckUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      })
      if (!response.ok) return null
      const current = await response.json() as { valid?: boolean; userId?: string; role?: string }
      if (!current.valid || current.userId !== userId || current.role !== role) return null
    }

    return { userId, role, platform, jti }
  } catch {
    return null
  }
}

function requireAdmin(socket: Socket): boolean {
  const session = socket.data.session as Session | undefined
  return session?.role === 'admin' && session.platform === 'admin'
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160
}

io.use(async (socket, next) => {
  const token = getToken(socket)
  if (!token) return next(new Error('Authentication required'))
  const session = await verifySessionToken(token)
  if (!session) return next(new Error('Invalid or expired session'))
  socket.data.session = session
  next()
})

io.on('connection', (socket) => {
  const session = socket.data.session as Session
  connectedUsers.set(socket.id, session)
  socket.join(`user-${session.userId}`)
  if (session.role === 'admin' && session.platform === 'admin') socket.join('admin-room')
  console.log(`Authenticated client connected: ${session.userId} (${session.role})`)

  // These events are server-controlled operational events. Only an authenticated
  // admin session may emit them; client-provided userId/role are never trusted.
  socket.on('order-created', (data: { orderId: string; orderNumber: string; userId: string; total: number }) => {
    if (!requireAdmin(socket) || !isSafeIdentifier(data?.orderId) || !isSafeIdentifier(data?.orderNumber) || !isSafeIdentifier(data?.userId)) return
    io.to('admin-room').emit('new-order', { ...data, emittedBy: session.userId })
  })

  socket.on('order-updated', (data: { orderId: string; orderNumber: string; userId: string; status: string; note?: string }) => {
    if (!requireAdmin(socket) || !isSafeIdentifier(data?.orderId) || !isSafeIdentifier(data?.orderNumber) || !isSafeIdentifier(data?.userId) || !isSafeIdentifier(data?.status)) return
    const payload = { ...data, emittedBy: session.userId }
    io.to(`user-${data.userId}`).emit('order-status-changed', payload)
    io.to('admin-room').emit('order-status-changed', payload)
  })

  socket.on('notify-user', (data: { userId: string; titleAr: string; titleEn: string; bodyAr: string; bodyEn: string; type: string }) => {
    if (!requireAdmin(socket) || !isSafeIdentifier(data?.userId) || !isSafeIdentifier(data?.type)) return
    io.to(`user-${data.userId}`).emit('notification', { ...data, emittedBy: session.userId })
  })

  socket.on('dashboard-refresh', () => {
    if (requireAdmin(socket)) io.to('admin-room').emit('refresh-stats')
  })

  socket.on('disconnect', () => {
    connectedUsers.delete(socket.id)
  })
})

// E-14: تخصيص صريح — 3005 (كان `PORT || 3004`). سجل المنافذ: config/ports.json
const port = Number(process.env.SYNC_PORT ?? 3005)
httpServer.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`FATAL: port ${port} already in use — consult config/ports.json for the registered owner before changing ports`)
  } else {
    console.error('FATAL: sync-service server error:', err)
  }
  process.exit(1)
})
httpServer.listen(port, () => {
  console.log(`Authenticated sync WebSocket server running on port ${port}`)
})

function shutdown() {
  io.close(() => httpServer.close(() => process.exit(0)))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
