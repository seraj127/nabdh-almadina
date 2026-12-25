import { NextResponse } from 'next/server'
import { db } from '@/lib/db'

export const dynamic = 'force-dynamic'

// GET /api/health — فحص جاهزية خفيف للاستضافة وموازنات الأحمال.
// لا يكشف أي سرّ: يقرع قاعدة البيانات بقراءة واحدة ويرد بحالة فقط.
export async function GET() {
  const startedAt = Date.now()
  try {
    await db.$queryRaw`SELECT 1`
    return NextResponse.json({
      ok: true,
      service: 'nabdh-almadina',
      database: 'ok',
      latencyMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    })
  } catch {
    return NextResponse.json(
      {
        ok: false,
        service: 'nabdh-almadina',
        database: 'unreachable',
        timestamp: new Date().toISOString(),
      },
      { status: 503 }
    )
  }
}
