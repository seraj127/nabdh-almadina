import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin, getSessionUser } from '@/lib/auth-utils';
import { sendPushNotification } from '@/lib/push-notifications';
import { notificationTypeToEmailTemplate, sendEmailToUser } from '@/lib/email';
import {
  OrderSideEffectError,
  releaseOrderStock,
  releaseCouponForOrder,
  reverseLoyaltyForOrder,
  deductStockOnDelivery,
  type OrderForSideEffects,
} from '@/lib/order-side-effects';
import {
  refundOrderOnCancellation,
  refundOrderViaStatusTransition,
} from '@/lib/refunds';
import { isDbDeadlock } from '@/lib/order-side-effects';

export const dynamic = 'force-dynamic';

// ─── Valid order statuses ───
const VALID_STATUSES = [
  'pending',
  'confirmed',
  'processing',
  'shipped',
  'delivered',
  'cancelled',
  'refunded',
  'partially_refunded',
];

// ─── Allowed refund transitions ───
// DELIVERED → REFUNDED | PARTIALLY_REFUNDED
// CONFIRMED/PROCESSING/SHIPPED → REFUNDED (cancel and refund)
const REFUND_TRANSITIONS: Record<string, string[]> = {
  delivered: ['refunded', 'partially_refunded'],
  confirmed: ['refunded'],
  processing: ['refunded'],
  shipped: ['refunded'],
};

// ─── Order select shape (shared between PATCH and GET) ───
const ORDER_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  paymentMethod: true,
  paymentStatus: true,
  subtotal: true,
  deliveryFee: true,
  discount: true,
  total: true,
  currency: true,
  notes: true,
  couponId: true,
  fraudScore: true,
  fraudFlagged: true,
  refundAmount: true,
  refundReason: true,
  deliveredAt: true,
  cancelledAt: true,
  refundedAt: true,
  createdAt: true,
  updatedAt: true,
  user: {
    select: { id: true, name: true, phone: true, email: true },
  },
  address: {
    select: {
      id: true,
      label: true,
      address: true,
      city: true,
      area: true,
      notes: true,
    },
  },
  items: {
    select: {
      id: true,
      nameAr: true,
      nameEn: true,
      price: true,
      quantity: true,
      total: true,
      image: true,
    },
  },
  statusLog: {
    select: {
      id: true,
      status: true,
      note: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' as const },
  },
};

// ─── PATCH: Update order status by ID ───
//
// Phase 1 / C-07 rewrite — atomic, conditional-everything:
//   - Status machine is re-validated against a FRESH read INSIDE the
//     transaction, then applied through a single conditional UPDATE
//     (WHERE status = <fresh>) — concurrent status changes (customer
//     cancellation racing an admin update) lose with 409, never
//     double-apply side effects.
//   - Cancellation / refund-from-undelivered side effects (stock release,
//     coupon release, loyalty reversal, wallet refund) run in the SAME
//     transaction, each guarded and result-checked. Any failure rolls
//     everything back.
//   - Wallet refunds (full and partial) are computed from the ACTUAL
//     recorded wallet payments inside the protected transaction; partial
//     refunds can never exceed the remaining wallet-paid amount, and the
//     same refund cannot execute twice (owner conditions 2 & 3).
//   - Audit identity comes from the VERIFIED session — x-user-id header
//     is never used (owner condition 5/C-01 class of fix).
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  // Verified identity for audit records — never the x-user-id header.
  const sessionUser = await getSessionUser(request);
  const adminId = sessionUser?.userId ?? null;

  try {
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { status, note, refundAmount, refundReason, codCollected } = body as {
      status?: string;
      note?: string;
      refundAmount?: number;
      refundReason?: string;
      codCollected?: boolean;
    };

    if (!status) {
      return NextResponse.json(
        { error: 'Status is required' },
        { status: 400 }
      );
    }

    if (!VALID_STATUSES.includes(status)) {
      return NextResponse.json(
        { error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` },
        { status: 400 }
      );
    }

    // Pre-fetch only for the friendly 404. Authoritative reads happen
    // INSIDE the transaction below.
    const exists = await db.order.findUnique({
      where: { id },
      select: { id: true, userId: true, orderNumber: true },
    });
    if (!exists) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const isRefundStatus = status === 'refunded' || status === 'partially_refunded';
    const isCancellation = status === 'cancelled';
    const isDelivery = status === 'delivered';

    let walletRefunded = 0;

    const updatedOrder = await db.$transaction(async (tx) => {
      // ── FRESH read inside the protected transaction ──
      const fresh = await tx.order.findUnique({
        where: { id },
        include: { items: true },
      });
      if (!fresh) throw new OrderSideEffectError('ORDER_NOT_FOUND', 'Order not found');

      const orderCtx: OrderForSideEffects = {
        id: fresh.id,
        userId: fresh.userId,
        orderNumber: fresh.orderNumber,
        couponId: fresh.couponId,
        currency: fresh.currency,
        items: fresh.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
      };

      // ── Refund validations against the FRESH state ──
      if (isRefundStatus) {
        const allowedNextStatuses = REFUND_TRANSITIONS[fresh.status];
        if (!allowedNextStatuses || !allowedNextStatuses.includes(status)) {
          throw new OrderSideEffectError(
            'REFUND_TRANSITION_INVALID',
            `Cannot refund order in "${fresh.status}" status. Refund is only allowed from: delivered, confirmed, processing, shipped.`
          );
        }

        if (status === 'partially_refunded') {
          if (refundAmount === undefined || typeof refundAmount !== 'number' || refundAmount <= 0) {
            throw new OrderSideEffectError(
              'PARTIAL_REFUND_INVALID',
              'refundAmount is required and must be greater than 0 for partial refunds'
            );
          }
          const orderTotal = Number(fresh.total);
          if (refundAmount > orderTotal) {
            throw new OrderSideEffectError(
              'PARTIAL_REFUND_EXCEEDS_TOTAL',
              `refundAmount (${refundAmount}) cannot exceed order total (${orderTotal})`
            );
          }
        }

        if (!refundReason || refundReason.trim() === '') {
          throw new OrderSideEffectError(
            'REFUND_REASON_REQUIRED',
            'refundReason is required for refund operations'
          );
        }
      }

      // ── Terminal status guards (fresh) ──
      if (
        (fresh.status === 'refunded' || fresh.status === 'partially_refunded') &&
        status !== fresh.status
      ) {
        throw new OrderSideEffectError(
          'ORDER_STATE_CONFLICT',
          `Cannot change status of a ${fresh.status} order`
        );
      }

      if (fresh.status === 'cancelled' && status === 'cancelled') {
        throw new OrderSideEffectError(
          'ORDER_STATE_CONFLICT',
          'Order is already cancelled'
        );
      }

      // ── Build update data ──
      const updateData: Record<string, unknown> = { status };

      if (isDelivery) {
        updateData.deliveredAt = new Date();
      }
      if (isCancellation) {
        updateData.cancelledAt = new Date();
      }

      // ── F-9: COD becomes paid ONLY on EXPLICIT collection evidence from
      // the admin (body.codCollected === true). `delivered` alone NEVER
      // implies collection — an unconfirmed delivery stays paymentStatus
      // 'pending' and is flagged by REC-10 until the collection is proven.
      const codConfirmable =
        isDelivery &&
        codCollected === true &&
        fresh.paymentMethod === 'cod' &&
        !['paid', 'refunded', 'partially_refunded'].includes(fresh.paymentStatus);
      if (codConfirmable) {
        updateData.paymentStatus = 'paid';
      }

      // ── Cancellation / refund side effects BEFORE the status claim ──
      // They run under the transaction; a failure rolls back everything.
      // (Reservation-release bookkeeping happens only when the order was
      // NOT already cancelled, to prevent double release.)
      const applyCancelEffects =
        (isCancellation && fresh.status !== 'cancelled') ||
        (isRefundStatus && fresh.status !== 'delivered');

      if (applyCancelEffects) {
        // Stock release (guarded per item)
        await releaseOrderStock(
          tx,
          orderCtx,
          isRefundStatus
            ? 'Stock released due to admin order refund (undelivered)'
            : 'Stock released due to admin order cancellation'
        );
        // Coupon release (guarded)
        await releaseCouponForOrder(tx, orderCtx);
      }

      // Loyalty reversal — read + duplication-guarded INSIDE the tx.
      if (applyCancelEffects) {
        await reverseLoyaltyForOrder(
          tx,
          orderCtx,
          isRefundStatus
            ? `Points reversed due to admin refund of order #${fresh.orderNumber}`
            : `Points reversed due to admin cancellation of order #${fresh.orderNumber}`
        );
      }

      // ── C-01/F-8: admin cancellation returns wallet money through the
      // SAME unified refund machine as the customer path
      // (refundOrderOnCancellation): wallet CAS + wallet ledger movement +
      // FORMAL Refund row + order roll-up + audit — one transaction, one
      // truth. The status claim below remains the single atomic decision
      // point; a lost race rolls the whole thing back.
      if (isCancellation) {
        const cancelRefund = await refundOrderOnCancellation(tx, {
          order: {
            id: fresh.id,
            userId: fresh.userId,
            orderNumber: fresh.orderNumber,
            currency: fresh.currency,
          },
          reason:
            refundReason?.trim() || note || `Admin cancellation of order #${fresh.orderNumber}`,
          actorId: adminId,
          audit: { ip: request.headers.get('x-forwarded-for') || null },
        });
        walletRefunded = cancelRefund.refunded;
      }

      // ── F-3: refund transitions run through the ONE shared refund machine
      // (refundOrderViaStatusTransition in refunds.ts) — transition
      // validation, ceiling snapshot BEFORE the money moves, wallet movement,
      // formal Refund row, ledger-true roll-up, CAS claim, status log and
      // audit all live in the unified service. The undelivered-cancellation
      // effects (stock/coupon/loyalty) still run above in the SAME tx.
      let refundTransitionOrder: { id: string; orderNumber: string; userId: string; status: string } | null = null;
      if (isRefundStatus) {
        const refundResult = await refundOrderViaStatusTransition(tx, {
          orderId: id,
          targetStatus: status,
          amount: refundAmount,
          reason: refundReason ?? '',
          note,
          actorId: adminId,
          audit: { ip: request.headers.get('x-forwarded-for') || null },
        });
        walletRefunded = refundResult.walletRefunded;
        refundTransitionOrder = refundResult.order;
      }

      // ── Delivery side effects: guarded stock deduction (I-03/S9) ──
      if (isDelivery && fresh.status !== 'delivered') {
        await deductStockOnDelivery(tx, orderCtx, adminId);
      }

      if (refundTransitionOrder) {
        // The unified refund machine (refundOrderViaStatusTransition) has
        // already performed the CAS claim, the status log and its own
        // REFUND_ORDER audit row inside THIS transaction — nothing more to
        // claim here. Claiming again would always lose (status already moved)
        // and roll the refund back.
        return tx.order.findUnique({ where: { id }, select: ORDER_SELECT });
      }

      // ── Audit log (verified session identity) ──
      const auditDetails: Record<string, unknown> = {
        from: fresh.status,
        to: status,
        actor: adminId,
      };
      if (codConfirmable) {
        auditDetails.codCollected = true;
        auditDetails.evidence = 'admin-explicit-confirmation';
      }

      // ── Status log note ──
      const statusLogNote = note || `Status changed to ${status}`;

      // ── Conditional status claim (single UPDATE, fresh-status guard) ──
      const claimed = await tx.order.updateMany({
        where: { id, status: fresh.status },
        data: updateData,
      });
      if (claimed.count !== 1) {
        throw new OrderSideEffectError(
          'ORDER_STATE_CONFLICT',
          'Order status changed concurrently — no modification was applied. Refresh and retry.'
        );
      }

      // ── Status log + audit (inside the same transaction) ──
      await tx.orderStatusLog.create({
        data: { orderId: id, status, note: statusLogNote },
      });

      // F-9: the COD collection confirmation gets its OWN status log entry so
      // the payment transition is auditable in the order timeline (the
      // carrier-webhook path writes the same record).
      if (codConfirmable) {
        await tx.orderStatusLog.create({
          data: {
            orderId: id,
            status: 'paid',
            note: 'COD collection confirmed by admin — order becomes paid',
          },
        });
      }

      await tx.auditLog.create({
        data: {
          userId: adminId,
          action: isCancellation
            ? 'CANCEL_ORDER'
            : 'UPDATE_ORDER_STATUS',
          entity: 'Order',
          entityId: id,
          details: JSON.stringify(auditDetails),
          ip: request.headers.get('x-forwarded-for') || null,
        },
      });

      // ── F-9: record the collection evidence on the shipment + a dedicated
      // audit trail so payment status, collection amount, order record and
      // reconciliation reports all tell the SAME story. ──
      if (codConfirmable) {
        await tx.shipment.updateMany({
          where: { orderId: id },
          data: { codCollected: true },
        });
        await tx.auditLog.create({
          data: {
            userId: adminId,
            action: 'COD_COLLECTION_CONFIRMED',
            entity: 'Order',
            entityId: id,
            details: JSON.stringify({
              orderId: id,
              orderNumber: fresh.orderNumber,
              evidence: 'admin-explicit-confirmation',
              paymentStatusAfter: 'paid',
              actor: adminId,
            }),
            ip: request.headers.get('x-forwarded-for') || null,
          },
        });
      }

      return tx.order.findUnique({ where: { id }, select: ORDER_SELECT });
    });

    // ── Notifications (non-critical — outside the transaction) ──
    const statusMessages: Record<string, { titleAr: string; titleEn: string; bodyAr: string; bodyEn: string }> = {
      pending: {
        titleAr: 'طلبك قيد الانتظار',
        titleEn: 'Order Pending',
        bodyAr: `طلبك رقم ${exists.orderNumber} قيد الانتظار للمراجعة`,
        bodyEn: `Your order #${exists.orderNumber} is pending review`,
      },
      confirmed: {
        titleAr: 'تم تأكيد طلبك',
        titleEn: 'Order Confirmed',
        bodyAr: `طلبك رقم ${exists.orderNumber} تم تأكيده وسيتم تجهيزه قريباً`,
        bodyEn: `Your order #${exists.orderNumber} has been confirmed and will be prepared soon`,
      },
      processing: {
        titleAr: 'جاري تجهيز طلبك',
        titleEn: 'Order Processing',
        bodyAr: `طلبك رقم ${exists.orderNumber} جاري تجهيزه الآن`,
        bodyEn: `Your order #${exists.orderNumber} is being prepared`,
      },
      shipped: {
        titleAr: 'تم شحن طلبك',
        titleEn: 'Order Shipped',
        bodyAr: `طلبك رقم ${exists.orderNumber} تم شحنه وهو في الطريق إليك`,
        bodyEn: `Your order #${exists.orderNumber} has been shipped and is on its way`,
      },
      delivered: {
        titleAr: 'تم تسليم طلبك',
        titleEn: 'Order Delivered',
        bodyAr: `طلبك رقم ${exists.orderNumber} تم تسليمه بنجاح`,
        bodyEn: `Your order #${exists.orderNumber} has been delivered successfully`,
      },
      cancelled: {
        titleAr: 'تم إلغاء طلبك',
        titleEn: 'Order Cancelled',
        bodyAr: `طلبك رقم ${exists.orderNumber} تم إلغاؤه بواسطة الإدارة${note ? `: ${note}` : ''}${walletRefunded > 0 ? ` — تم استرداد ${walletRefunded} د.ل إلى محفظتك` : ''}`,
        bodyEn: `Your order #${exists.orderNumber} has been cancelled by admin${note ? `: ${note}` : ''}${walletRefunded > 0 ? ` — ${walletRefunded} LYD refunded to your wallet` : ''}`,
      },
      refunded: {
        titleAr: 'تم استرداد مبلغ طلبك',
        titleEn: 'Order Refunded',
        bodyAr: `تم استرداد مبلغ طلبك رقم ${exists.orderNumber} بالكامل${walletRefunded > 0 ? ` — ${walletRefunded} د.ل إلى محفظتك` : ''}`,
        bodyEn: `Your order #${exists.orderNumber} has been fully refunded${walletRefunded > 0 ? ` — ${walletRefunded} LYD to your wallet` : ''}`,
      },
      partially_refunded: {
        titleAr: 'تم استرداد جزء من مبلغ طلبك',
        titleEn: 'Order Partially Refunded',
        bodyAr: `تم استرداد جزء من مبلغ طلبك رقم ${exists.orderNumber}`,
        bodyEn: `Your order #${exists.orderNumber} has been partially refunded`,
      },
    };

    const msg = statusMessages[status];
    if (msg) {
      try {
        const notif = await db.notification.create({
          data: {
            userId: exists.userId,
            titleAr: msg.titleAr,
            titleEn: msg.titleEn,
            bodyAr: msg.bodyAr,
            bodyEn: msg.bodyEn,
            type: 'order',
          },
        });

        // Send push notification to user's devices (fire-and-forget)
        sendPushNotification(exists.userId, {
          titleAr: msg.titleAr,
          titleEn: msg.titleEn,
          bodyAr: msg.bodyAr,
          bodyEn: msg.bodyEn,
          data: {
            notificationId: notif.id,
            type: 'order',
            orderId: id,
            orderNumber: exists.orderNumber,
            status,
          },
        }).catch((err) => {
          console.error('[ADMIN_ORDER] Push notification failed:', err);
        });

        // Send email notification (fire-and-forget)
        const emailTemplate = notificationTypeToEmailTemplate('order');
        if (emailTemplate) {
          sendEmailToUser(exists.userId, emailTemplate, {
            customerName: exists.userId,
            orderNumber: exists.orderNumber,
          }).catch((err) => {
            console.error('[ADMIN_ORDER] Email notification failed:', err);
          });
        }
      } catch {
        // Non-critical — don't fail the status update
      }
    }

    return NextResponse.json({
      order: serializeDecimal(updatedOrder),
      walletRefunded,
      message: isRefundStatus
        ? `Order ${status === 'refunded' ? 'fully' : 'partially'} refunded successfully`
        : isCancellation
          ? 'Order cancelled successfully'
          : 'Order status updated successfully',
    });
  } catch (error) {
    if (error instanceof OrderSideEffectError) {
      // Financial/stock integrity failures are 409 conflicts — never
      // silently half-applied, never masked as 500.
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 409 }
      );
    }
    if (isDbDeadlock(error)) {
      // F-8/PG: a deadlock victim rolled back COMPLETELY (zero money effect)
      // — refresh and retry; the winner already applied the transition.
      return NextResponse.json(
        { error: 'Order status changed concurrently — no modification was applied. Refresh and retry.', code: 'DEADLOCK_RETRY' },
        { status: 409 }
      );
    }
    console.error('[ADMIN_ORDER_PATCH]', error);
    return NextResponse.json(
      { error: 'Failed to update order' },
      { status: 500 }
    );
  }
}

// ─── GET: Get single order details ───
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { id } = await params;

    const order = await db.order.findUnique({
      where: { id },
      select: {
        ...ORDER_SELECT,
        items: {
          select: {
            id: true,
            productId: true,
            nameAr: true,
            nameEn: true,
            price: true,
            quantity: true,
            total: true,
            image: true,
          },
        },
      },
    });

    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    return NextResponse.json({ order: serializeDecimal(order) });
  } catch (error) {
    console.error('[ADMIN_ORDER_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch order' },
      { status: 500 }
    );
  }
}
