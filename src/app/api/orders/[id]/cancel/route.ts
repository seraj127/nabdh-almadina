import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth-utils';
import { checkRateLimitIdentity } from '@/lib/rate-limit';
import {
  OrderSideEffectError,
  releaseOrderStock,
  releaseCouponForOrder,
  reverseLoyaltyForOrder,
} from '@/lib/order-side-effects';
import { refundOrderOnCancellation } from '@/lib/refunds';
import { isDbDeadlock } from '@/lib/order-side-effects';

export const runtime = 'nodejs';

// ─── POST /api/orders/[id]/cancel — cancel an order ─────────────────
//
// Phase 1 / C-07 rewrite — atomic cancellation:
//   1. Conditional claim of the order (pending|confirmed → cancelled).
//      A single UPDATE ... WHERE status IN (...) — exactly one of two
//      concurrent cancellations (customer + admin, or two tabs) wins;
//      the loser gets 409 and NOTHING executes for it.
//   2. Stock release, coupon release, loyalty reversal and wallet refund
//      all run inside the SAME transaction; every conditional update is
//      result-checked and any failure rolls back EVERYTHING (no partial
//      cancellation, no partial refund).
//   3. Wallet refund is tied to the ACTUAL amount deducted from the
//      wallet (recorded PaymentTransaction.amount), with record-integrity
//      checks (amount positive/finite, currency and owner matching).
//   4. Loyalty reversal re-reads the earn record inside the transaction
//      and is duplication-guarded; balance can never go negative (د-2).

const CANCELLABLE_STATUSES = ['pending', 'confirmed'];

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId } = authResult;

    const { id } = await params;

    if (!id) {
      return NextResponse.json({ error: 'معرف الطلب مطلوب' }, { status: 400 });
    }

    // Interim per-instance rate limit (documented limitation — see
    // src/lib/rate-limit.ts).
    const limited = checkRateLimitIdentity(request, `order-cancel:${userId}`, {
      limit: 10,
      windowMs: 60 * 60 * 1000,
    });
    if (limited) return limited;

    // Parse optional reason from body
    let reason = '';
    try {
      const body = await request.json();
      reason = (body.reason as string) || '';
    } catch {
      // body is optional / may be empty
    }

    // Pre-fetch for the friendly 404/403 messages. The authoritative
    // state check happens through the conditional claim INSIDE the
    // transaction below.
    const order = await db.order.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!order) {
      return NextResponse.json({ error: 'الطلب غير موجود' }, { status: 404 });
    }

    // Verify the user owns the order
    if (order.userId !== userId) {
      return NextResponse.json(
        { error: 'غير مصرح — لا يمكنك إلغاء طلب لا يخصك' },
        { status: 403 }
      );
    }

    const now = new Date();
    const statusLogNote = reason
      ? `تم إلغاء الطلب: ${reason}`
      : 'تم إلغاء الطلب بواسطة العميل';

    let refundedWallet = 0;
    let refundedPoints = 0;

    await db.$transaction(async (tx) => {
      // 1) Conditional claim — the single atomic decision point.
      const claimed = await tx.order.updateMany({
        where: {
          id,
          userId,
          status: { in: CANCELLABLE_STATUSES },
        },
        data: { status: 'cancelled', cancelledAt: now },
      });
      if (claimed.count !== 1) {
        throw new OrderSideEffectError(
          'ORDER_STATE_CONFLICT',
          'لا يمكن إلغاء الطلب في حالته الحالية — ربما تم إلغاؤه أو تغيّرت حالته للتو'
        );
      }

      // 2) Status log
      await tx.orderStatusLog.create({
        data: { orderId: id, status: 'cancelled', note: statusLogNote },
      });

      // 3) Stock release (guarded per item)
      await releaseOrderStock(
        tx,
        {
          id: order.id,
          userId: order.userId,
          orderNumber: order.orderNumber,
          couponId: order.couponId,
          currency: order.currency,
          items: order.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
        },
        'Stock released due to order cancellation'
      );

      // 4) Coupon release (guarded)
      await releaseCouponForOrder(tx, {
        id: order.id,
        userId: order.userId,
        orderNumber: order.orderNumber,
        couponId: order.couponId,
        currency: order.currency,
        items: order.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
      });

      // 5) Loyalty reversal (in-transaction re-read + duplication guard)
      refundedPoints = await reverseLoyaltyForOrder(
        tx,
        {
          id: order.id,
          userId: order.userId,
          orderNumber: order.orderNumber,
          couponId: order.couponId,
          currency: order.currency,
          items: order.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
        },
        `Points reversed due to cancellation of order #${order.orderNumber}`
      );

      // 6) Wallet refund — the SAME unified refund machine as the admin
      // path (F-3/F-8 unification): wallet CAS + wallet ledger movement +
      // FORMAL Refund row + order roll-up + audit, all inside THIS
      // transaction. A race between a customer cancellation and an admin
      // cancellation can never double-refund (per-payment CAS) and never
      // lose the refund (loser rolls back completely via the claim above).
      const cancelRefund = await refundOrderOnCancellation(tx, {
        order: {
          id: order.id,
          userId: order.userId,
          orderNumber: order.orderNumber,
          currency: order.currency,
        },
        reason: reason || 'إلغاء الطلب',
        actorId: userId,
      });
      refundedWallet = cancelRefund.refunded;
    });

    // 8) Notification (non-critical — outside the transaction)
    try {
      await db.notification.create({
        data: {
          userId: order.userId,
          titleAr: 'تم إلغاء طلبك',
          titleEn: 'Order Cancelled',
          bodyAr: `طلبك رقم ${order.orderNumber} تم إلغاؤه بنجاح${reason ? `: ${reason}` : ''}${refundedWallet > 0 ? ` — تم استرداد ${refundedWallet} د.ل إلى محفظتك` : ''}`,
          bodyEn: `Your order #${order.orderNumber} has been cancelled${reason ? `: ${reason}` : ''}${refundedWallet > 0 ? ` — ${refundedWallet} LYD refunded to your wallet` : ''}`,
          type: 'order',
        },
      });
    } catch {
      // Non-critical — don't fail the cancellation
    }

    return NextResponse.json({
      success: true,
      message: 'تم إلغاء الطلب بنجاح',
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        status: 'cancelled',
        cancelledAt: now.toISOString(),
      },
      refundedPoints,
      refundedWallet,
    });
  } catch (error) {
    if (error instanceof OrderSideEffectError) {
      const status =
        error.code === 'ORDER_STATE_CONFLICT' ||
        error.code === 'WALLET_REFUND_CONFLICT' ||
        error.code === 'LOYALTY_ALREADY_REVERSED'
          ? 409
          : 409; // integrity failures are reported as conflicts, never 500
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status }
      );
    }
    if (isDbDeadlock(error)) {
      // F-8/PG: a deadlock victim rolled back COMPLETELY (zero money effect)
      // — the client may safely retry; the winner already applied the refund.
      return NextResponse.json(
        { error: 'تعارض تزامن أثناء الإلغاء — لم يُطبق أي تغيير. أعد المحاولة.', code: 'DEADLOCK_RETRY' },
        { status: 409 }
      );
    }
    console.error('[ORDER_CANCEL_POST]', error);
    return NextResponse.json({ error: 'فشل في إلغاء الطلب' }, { status: 500 });
  }
}
