import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = 'force-dynamic';

// Bulk subcategory seeding is intentionally unavailable through HTTP.
// It can overwrite parent relationships and must use a reviewed maintenance procedure.
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    {
      error: 'Subcategory seeding is disabled on the admin HTTP API. Use a reviewed maintenance procedure.',
      code: 'SEED_ENDPOINT_DISABLED',
    },
    { status: 410 }
  );
}
