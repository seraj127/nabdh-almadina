import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// POST /api/shipping/sync
// Disabled until a real carrier API and signed event contract are configured.
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    { error: 'مزامنة الشحن غير متاحة حتى ربط واجهة شركة الشحن الحقيقية', code: 'CARRIER_SYNC_UNAVAILABLE' },
    { status: 503 }
  );
}
