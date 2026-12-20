import { NextRequest, NextResponse } from 'next/server';
import { createHmac, timingSafeEqual } from 'crypto';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

// Only a provider-signed raw-body HMAC may change payment state.
export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();
    const signatureHeader = request.headers.get('x-payment-signature') || '';
    const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET;

    if (!webhookSecret) {
      console.error('[Payment Webhook] PAYMENT_WEBHOOK_SECRET is not set; rejecting request');
      return NextResponse.json({ error: 'Webhook not configured' }, { status: 500 });
    }
    if (!signatureHeader) {
      return NextResponse.json({ error: 'Missing webhook signature' }, { status: 401 });
    }

    const suppliedSignature = signatureHeader.startsWith('sha256=')
      ? signatureHeader.slice('sha256='.length)
      : signatureHeader;
    const expectedSignature = createHmac('sha256', webhookSecret).update(rawBody, 'utf8').digest('hex');
    if (!safeEqual(suppliedSignature, expectedSignature)) {
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    const transactionId = typeof body.transactionId === 'string' ? body.transactionId : '';
    const gatewayTxnId = typeof body.gatewayTxnId === 'string' ? body.gatewayTxnId : '';
    const status = typeof body.status === 'string' ? body.status.toLowerCase() : '';
    const successfulStatuses = ['completed', 'paid', 'success'];
    const failedStatuses = ['failed', 'declined', 'cancelled'];
    if ((!transactionId && !gatewayTxnId) || (!successfulStatuses.includes(status) && !failedStatuses.includes(status))) {
      return NextResponse.json({ error: 'Valid transaction reference and status are required' }, { status: 400 });
    }

    const txn = transactionId
      ? await db.paymentTransaction.findUnique({ where: { id: transactionId } })
      : await db.paymentTransaction.findFirst({ where: { gatewayTxnId } });
    if (!txn) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
    }
    if (txn.method !== 'card') {
      return NextResponse.json({ error: 'Webhook method does not match this transaction' }, { status: 409 });
    }
    if (txn.status === 'completed') {
      return NextResponse.json({ success: true, message: 'Already processed', status: 'completed' });
    }
    if (txn.status !== 'pending' && txn.status !== 'processing') {
      return NextResponse.json({ error: 'Payment transaction is no longer processable' }, { status: 409 });
    }

    const isSuccessful = successfulStatuses.includes(status);
    const result = await db.$transaction(async (tx) => {
      const claim = await tx.paymentTransaction.updateMany({
        where: { id: txn.id, status: { in: ['pending', 'processing'] } },
        data: {
          status: isSuccessful ? 'completed' : 'failed',
          ...(gatewayTxnId ? { gatewayTxnId } : {}),
          ...(typeof body.cardLast4 === 'string' && /^\d{4}$/.test(body.cardLast4) ? { cardLast4: body.cardLast4 } : {}),
          ...(typeof body.cardBrand === 'string' ? { cardBrand: body.cardBrand.slice(0, 32) } : {}),
          ...(isSuccessful ? { paidAt: new Date() } : {}),
        },
      });
      if (claim.count !== 1) return false;

      if (isSuccessful && txn.orderId) {
        const orderClaim = await tx.order.updateMany({
          where: {
            id: txn.orderId,
            paymentStatus: { not: 'refunded' },
            status: { not: 'refunded' },
          },
          data: { paymentStatus: 'paid' },
        });
        if (orderClaim.count !== 1) throw new Error('PAYMENT_ORDER_STATE_CONFLICT');
      }
      return true;
    });

    if (!result) {
      const current = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
      if (current?.status === 'completed') {
        return NextResponse.json({ success: true, message: 'Already processed', status: 'completed' });
      }
      return NextResponse.json({ error: 'Payment state changed during webhook processing' }, { status: 409 });
    }

    return NextResponse.json({ success: true, status: isSuccessful ? 'completed' : 'failed' });
  } catch (error) {
    if (error instanceof Error && error.message === 'PAYMENT_ORDER_STATE_CONFLICT') {
      return NextResponse.json({ error: 'Linked order is missing or already refunded' }, { status: 409 });
    }
    console.error('[Payment Webhook] Error:', error);
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}
