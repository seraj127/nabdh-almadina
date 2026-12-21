import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = 'force-dynamic';

// Seeding mutates catalog data and must only run through a reviewed,
// explicit maintenance procedure, never through an ordinary HTTP GET.
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    {
      error: 'Category seeding is disabled on the admin HTTP API. Use a reviewed maintenance procedure.',
      code: 'SEED_ENDPOINT_DISABLED',
    },
    { status: 410 }
  );
}
