import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return NextResponse.json({}, { status: 204, headers: corsHeaders });
}

// A tracking number is not a shipping label. Never return it as a label URL
// or base64 payload when no carrier label API is configured.
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    { error: 'ملصق الشحن غير متاح حتى توفيره من شركة الشحن', code: 'CARRIER_LABEL_UNAVAILABLE' },
    { status: 503, headers: corsHeaders }
  );
}
