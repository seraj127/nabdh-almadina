import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/payment/upload-receipt — DISABLED (Phase 1 security lockdown)
//
// Bank-transfer receipts were part of the (now disabled) non-COD payment
// flow. This route also wrote uploaded files into `public/uploads/receipts`
// — publicly served, which is a privacy concern for financial documents.
// With bank transfer disabled there is no legitimate consumer.
// Closed with 410 Gone.
// ═══════════════════════════════════════════════════════════════════════
export async function POST(_req: NextRequest) {
  return NextResponse.json(
    {
      error:
        'رفع إيصالات التحويل معطّل — لا توجد وسيلة دفع غير الدفع عند الاستلام في هذه المرحلة',
    },
    { status: 410 }
  );
}
