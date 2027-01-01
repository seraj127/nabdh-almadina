import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAuth } from '@/lib/auth-utils';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// GET /api/payment/[id] — READ-ONLY (owner decision د-4)
//
// Returns a payment transaction for its owner with sensitive/internal data
// stripped. The raw `metadata` JSON may contain internal approval data and
// is never returned to the client. Only the transaction owner may read it.
// ═══════════════════════════════════════════════════════════════════════
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId: authUserId } = authResult;

    const { id } = await params;

    const txn = await db.paymentTransaction.findUnique({
      where: { id },
    });

    if (!txn) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
    }

    // Ownership check — a transaction belongs to exactly one user.
    if (txn.userId !== authUserId) {
      return NextResponse.json(
        { error: 'Forbidden – you can only view your own transactions' },
        { status: 403 }
      );
    }

    // Strip internal metadata; expose only owner-safe display fields.
    // cardLast4 is by design the last 4 digits only.
    const safeTxn = {
      id: txn.id,
      orderId: txn.orderId,
      amount: txn.amount,
      currency: txn.currency,
      method: txn.method,
      status: txn.status,
      gatewayName: txn.gatewayName,
      cardLast4: txn.cardLast4,
      cardBrand: txn.cardBrand,
      bankReference: txn.bankReference,
      receiptUrl: txn.receiptUrl,
      refundReason: txn.refundReason,
      refundedAt: txn.refundedAt,
      paidAt: txn.paidAt,
      createdAt: txn.createdAt,
      updatedAt: txn.updatedAt,
    };

    return NextResponse.json({ transaction: serializeDecimal(safeTxn) });
  } catch (error) {
    console.error('[PAYMENT_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch payment transaction' },
      { status: 500 }
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════
// PATCH /api/payment/[id] — DISABLED (Phase 1 security lockdown)
//
// This endpoint previously allowed: approving bank transfers, cancelling
// payments, generic status changes, and refunds with a non-atomic
// read-then-write pattern (double-refund race) and a hardcoded
// `approvedBy: 'admin'` string instead of a verified identity.
//
// Wallet refunds now happen exclusively through the guarded, atomic
// order-cancellation / order-refund flows:
//   - POST /api/orders/[id]/cancel        (customer cancellation)
//   - PATCH /api/admin/orders/[id]       (admin cancel / refund)
// Closed with 410 Gone.
// ═══════════════════════════════════════════════════════════════════════
export async function PATCH(
  _req: NextRequest,
  _ctx: { params: Promise<{ id: string }> }
) {
  return NextResponse.json(
    {
      error:
        'تعديل معاملات الدفع معطّل — الاستردادات تُنفَّذ حصراً عبر مسارات إلغاء/استرداد الطلب المحروسة',
    },
    { status: 410 }
  );
}
