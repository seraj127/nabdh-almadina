import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/payment/webhook — DISABLED (Phase 1 security lockdown)
//
// There is no active electronic payment gateway, so there is no legitimate
// webhook sender. Although this route validated a shared secret when
// configured, keeping an open payment-state-mutation endpoint for a
// non-existent integration is unnecessary attack surface.
// Closed with 410 Gone.
//
// Re-activation belongs to the signed-gateway phase and requires explicit
// owner approval.
// ═══════════════════════════════════════════════════════════════════════
export async function POST(_req: NextRequest) {
  return NextResponse.json(
    {
      error:
        'بوابة الدفع الإلكتروني معطّلة — لا توجد بوابة مفعّلة في هذه المرحلة',
    },
    { status: 410 }
  );
}
