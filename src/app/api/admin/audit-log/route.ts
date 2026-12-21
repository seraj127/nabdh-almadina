import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── GET: List audit log entries with bounded pagination ───
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get('action') || '';
    const entity = searchParams.get('entity') || '';
    const rawLimit = searchParams.get('limit') ?? '50';
    const rawOffset = searchParams.get('offset') ?? '0';

    if (!/^\d+$/.test(rawLimit) || !/^\d+$/.test(rawOffset)) {
      return NextResponse.json({ error: 'limit and offset must be non-negative integers', code: 'INVALID_PAGINATION' }, { status: 400 });
    }
    const parsedLimit = Number(rawLimit);
    const offset = Number(rawOffset);
    if (!Number.isSafeInteger(parsedLimit) || !Number.isSafeInteger(offset) || offset > 1_000_000) {
      return NextResponse.json({ error: 'Pagination values are outside the supported range', code: 'PAGINATION_OUT_OF_RANGE' }, { status: 400 });
    }
    const limit = Math.min(100, Math.max(1, parsedLimit));

    const where: Record<string, unknown> = {};
    if (action) where.action = action;
    if (entity) where.entity = entity;

    const [logs, total] = await Promise.all([
      db.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.auditLog.count({ where }),
    ]);

    return NextResponse.json({ logs: serializeDecimal(logs), total });
  } catch (error) {
    console.error('[ADMIN_AUDIT_LOG_GET]', error);
    return NextResponse.json({ error: 'Failed to fetch audit logs' }, { status: 500 });
  }
}
