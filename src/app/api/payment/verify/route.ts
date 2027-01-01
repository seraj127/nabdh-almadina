import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/payment/verify — DISABLED (Phase 1 security lockdown)
//
// This endpoint previously trusted caller-supplied `status` and could flip
// a PaymentTransaction to completed — a payment could be "verified" by the
// customer itself (C-02). With all gateway payments disabled and COD being
// the only method, there is nothing legitimate left to verify through this
// route. Closed with 410 Gone.
//
// Re-activation requires a signed gateway callback (webhook) with a
// verified signature, and explicit owner approval in a future phase.
// ═══════════════════════════════════════════════════════════════════════
export async function POST(_req: NextRequest) {
  return NextResponse.json(
    {
      error:
        'مسار تحقق الدفع معطّل حالياً — لا توجد بوابة دفع إلكترونية مفعّلة، والدفع عند الاستلام هو الطريقة الوحيدة',
    },
    { status: 410 }
  );
}
