import { db } from '@/lib/db';

const CUSTOMER_CANCELLABLE_STATUSES = ['pending'] as const;

export type CustomerCancellationErrorCode =
  | 'ORDER_NOT_FOUND'
  | 'ORDER_FORBIDDEN'
  | 'ORDER_NOT_CANCELLABLE'
  | 'ORDER_STOCK_RESERVATION_INCONSISTENT'
  | 'ORDER_COUPON_USAGE_INCONSISTENT'
  | 'ORDER_LOYALTY_BALANCE_INCONSISTENT';

export class CustomerCancellationError extends Error {
  constructor(public readonly code: CustomerCancellationErrorCode) {
    super(code);
    this.name = 'CustomerCancellationError';
  }
}

/**
 * Cancel a customer's pending order exactly once; accepted carrier orders require carrier cancellation.
 * All financial/stock side effects are committed in the same transaction
 * as the conditional order-state transition.
 */
export async function cancelCustomerOrder(input: {
  orderId: string;
  userId: string;
  reason?: string;
}) {
  const order = await db.order.findUnique({
    where: { id: input.orderId },
    include: { items: true },
  });

  if (!order) {
    throw new CustomerCancellationError('ORDER_NOT_FOUND');
  }
  if (order.userId !== input.userId) {
    throw new CustomerCancellationError('ORDER_FORBIDDEN');
  }
  if (!CUSTOMER_CANCELLABLE_STATUSES.includes(order.status as (typeof CUSTOMER_CANCELLABLE_STATUSES)[number])) {
    throw new CustomerCancellationError('ORDER_NOT_CANCELLABLE');
  }

  const cancelledAt = new Date();
  const note = input.reason
    ? `تم إلغاء الطلب: ${input.reason}`
    : 'تم إلغاء الطلب بواسطة العميل';

  const pointsToRefund = await db.$transaction(async (tx) => {
    // Compare-and-set: only one concurrent cancellation can win.
    const claimed = await tx.order.updateMany({
      where: {
        id: input.orderId,
        userId: input.userId,
        status: { in: [...CUSTOMER_CANCELLABLE_STATUSES] },
      },
      data: { status: 'cancelled', cancelledAt },
    });

    if (claimed.count !== 1) {
      throw new CustomerCancellationError('ORDER_NOT_CANCELLABLE');
    }

    await tx.orderStatusLog.create({
      data: { orderId: input.orderId, status: 'cancelled', note },
    });

    // Each release is guarded by the current reserved quantity. A mismatch
    // aborts the whole transaction instead of silently clamping to zero.
    for (const item of order.items) {
      const released = await tx.product.updateMany({
        where: {
          id: item.productId,
          reservedStock: { gte: item.quantity },
        },
        data: { reservedStock: { decrement: item.quantity } },
      });

      if (released.count !== 1) {
        throw new CustomerCancellationError('ORDER_STOCK_RESERVATION_INCONSISTENT');
      }

      await tx.inventoryMovement.create({
        data: {
          productId: item.productId,
          type: 'release',
          quantity: item.quantity,
          reference: order.orderNumber,
          note: 'Stock released due to order cancellation',
        },
      });
    }

    if (order.couponId) {
      const couponRelease = await tx.coupon.updateMany({
        where: { id: order.couponId, usageCount: { gte: 1 } },
        data: { usageCount: { decrement: 1 } },
      });

      if (couponRelease.count !== 1) {
        throw new CustomerCancellationError('ORDER_COUPON_USAGE_INCONSISTENT');
      }
    }

    const earned = await tx.loyaltyTransaction.findFirst({
      where: { orderId: input.orderId, type: 'earn' },
    });
    const points = earned?.points ?? 0;

    if (points > 0) {
      const loyaltyReversal = await tx.user.updateMany({
        where: { id: order.userId, loyaltyPoints: { gte: points } },
        data: { loyaltyPoints: { decrement: points } },
      });
      if (loyaltyReversal.count !== 1) {
        throw new CustomerCancellationError('ORDER_LOYALTY_BALANCE_INCONSISTENT');
      }
      await tx.loyaltyTransaction.create({
        data: {
          userId: order.userId,
          type: 'expire',
          points,
          orderId: input.orderId,
          description: `Points reversed due to cancellation of order #${order.orderNumber}`,
        },
      });
    }

    return points;
  });

  // Notification is deliberately outside the transaction and non-critical.
  try {
    await db.notification.create({
      data: {
        userId: order.userId,
        titleAr: 'تم إلغاء طلبك',
        titleEn: 'Order Cancelled',
        bodyAr: `طلبك رقم ${order.orderNumber} تم إلغاؤه بنجاح${input.reason ? `: ${input.reason}` : ''}`,
        bodyEn: `Your order #${order.orderNumber} has been cancelled${input.reason ? `: ${input.reason}` : ''}`,
        type: 'order',
      },
    });
  } catch {
    // Notification failure must not undo a committed cancellation.
  }

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: 'cancelled' as const,
    cancelledAt,
    refundedPoints: pointsToRefund,
  };
}
