import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return NextResponse.json({}, { status: 204, headers: corsHeaders });
}

// Legacy multi-carrier pricing is disabled: its DB/static fallbacks are not
// authoritative and may advertise unverified fees or delivery-time promises.
export async function GET(_request: NextRequest) {
  return NextResponse.json({
    result: null,
    alternatives: [],
    error: 'Carrier rates are unavailable until a real carrier integration is configured.',
    code: 'CARRIER_RATE_UNAVAILABLE',
  }, { status: 503, headers: corsHeaders });
}
