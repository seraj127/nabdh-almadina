import { NextRequest, NextResponse } from 'next/server';
import { getEmailLogs } from '@/lib/email';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

const MAX_LIMIT = 100;
const MAX_OFFSET = 1_000_000;

function parseNonNegativeInteger(value: string | null, fallback: number): number | null {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

// GET /api/admin/email/logs
export async function GET(request: NextRequest) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { searchParams } = new URL(request.url);
    const userIdValue = searchParams.get('userId');
    const userId = userIdValue?.trim() || undefined;
    if (userId && userId.length > 128) {
      return NextResponse.json(
        { error: 'Invalid userId', code: 'INVALID_USER_ID' },
        { status: 400 }
      );
    }

    const requestedLimit = parseNonNegativeInteger(searchParams.get('limit'), 50);
    const page = parseNonNegativeInteger(searchParams.get('page'), 1);
    if (requestedLimit === null || requestedLimit < 1 || page === null || page < 1) {
      return NextResponse.json(
        { error: 'Pagination values must be positive integers', code: 'INVALID_PAGINATION' },
        { status: 400 }
      );
    }

    const limit = Math.min(MAX_LIMIT, requestedLimit);
    const offset = (page - 1) * limit;
    if (!Number.isSafeInteger(offset) || offset > MAX_OFFSET) {
      return NextResponse.json(
        { error: 'Requested page is outside the supported range', code: 'PAGINATION_OUT_OF_RANGE' },
        { status: 400 }
      );
    }

    const result = await getEmailLogs(userId, limit, offset);

    return NextResponse.json({
      logs: result.logs,
      pagination: {
        page,
        limit,
        total: result.total,
        totalPages: Math.ceil(result.total / limit),
      },
    });
  } catch (error) {
    console.error('[Email Logs] Error:', error);
    return NextResponse.json({ error: 'Failed to fetch email logs' }, { status: 500 });
  }
}
