import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/payment/initiate — DISABLED (Phase 1 security lockdown)
//
// COD (cash on delivery) is the ONLY active payment method and is handled
// entirely inside POST /api/orders — no Payment transaction is created for
// COD orders. This endpoint previously accepted a client-supplied amount
// and could mark card payments as completed without a real gateway
// (simulated success). It is now closed with 410 Gone.
//
// Re activation requires: a signed/integrated gateway, server-derived
// amounts, ownership checks, and explicit owner approval in a future phase.
// ═══════════════════════════════════════════════════════════════════════
export async function POST(_req: NextRequest) {
  return NextResponse.json(
    {
      error:
        'مسار بدء الدفع معطّل حالياً — الدفع عند الاستلام هو الطريقة الوحيدة المتاحة ويُعالَج ضمن إنشاء الطلب',
    },
    { status: 410 }
  );
}
