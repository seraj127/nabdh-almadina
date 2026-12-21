import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = 'force-dynamic';

// This legacy endpoint creates synthetic orders, financial activity, reviews,
// and vendor records in the application's database. It is intentionally
// disabled: demo fixtures must never be mixed with real customer/business data.
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    {
      error: 'Synthetic admin seeding is disabled. Use isolated test fixtures instead.',
      code: 'ADMIN_SEED_DISABLED',
    },
    { status: 410 }
  );
}
