import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Carrier-Signature, X-Carrier-Code',
};

export async function OPTIONS() {
  return NextResponse.json({}, { status: 204, headers: corsHeaders });
}

// Carrier webhook writes are disabled until a real carrier is selected and
// its signature scheme, payload contract, replay protection, and event mapping
// have been implemented and verified. Never accept unsigned status assertions.
export async function POST(_request: NextRequest) {
  return NextResponse.json({
    error: 'Carrier webhook processing is unavailable until a verified carrier integration is configured.',
    code: 'CARRIER_WEBHOOK_UNAVAILABLE',
  }, { status: 503, headers: corsHeaders });
}
