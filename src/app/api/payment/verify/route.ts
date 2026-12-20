import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth-utils';
import { serializeDecimal } from '@/lib/serialize';

export const dynamic = 'force-dynamic';

// Browser return URLs are not proof of payment. This endpoint only reports
// the server-verified transaction state; only the signed webhook may mutate it.
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;

    const body = await request.json();
    const transactionId = body?.transactionId;
    if (typeof transactionId !== 'string' || !transactionId) {
      return NextResponse.json({ error: 'transactionId is required' }, { status: 400 });
    }

    const transaction = await db.paymentTransaction.findUnique({
      where: { id: transactionId },
    });
    if (!transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
    }
    if (transaction.userId !== authResult.userId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    return NextResponse.json({
      success: transaction.status === 'completed',
      transaction: serializeDecimal(transaction),
      status: transaction.status,
      message: transaction.status === 'completed'
        ? 'Payment has been verified by the server'
        : 'Payment has not been confirmed by the payment provider',
    });
  } catch (error) {
    console.error('[Payment Verify] Error:', error);
    return NextResponse.json({ error: 'Failed to read payment status' }, { status: 500 });
  }
}
