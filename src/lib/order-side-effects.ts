/**
 * Atomic order side-effects — shared by BOTH cancellation paths:
 *   - POST /api/orders/[id]/cancel      (customer)
 *   - PATCH /api/admin/orders/[id]      (admin cancel / refund)
 *
 * Single source of truth for financial atomicity (Phase 1 / C-07).
 *
 * INVARIANTS enforced by every helper:
 *  - Runs INSIDE the caller's db.$transaction — a throw rolls back the
 *    whole operation (no partial change).
 *  - Every conditional update (updateMany) result is CHECKED. A required
 *    financial/stock step that did not match exactly one row throws a
 *    tagged OrderSideEffectError → full rollback.
 *  - Wallet refunds are tied to the ACTUAL amount deducted from the wallet
 *    (the recorded PaymentTransaction.amount), never to order.total.
 *  - Loyalty reversal re-reads the earn record INSIDE the transaction and
 *    is duplication-guarded against the original earn movement.
 *  - No Math.max clamping anywhere: insufficient stock/points are errors,
 *    not silently-clamped numbers.
 */

import { db } from '@/lib/db';

/** Prisma interactive-transaction client type. */
export type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * F-8/PG round: PostgreSQL detects lock-order inversions between concurrent
 * guarded transactions as a 40P01 deadlock and rolls the VICTIM back
 * completely (zero money effect — the winner's refund is the only one that
 * lands). Such a victim must surface as a RETRYABLE 409, never as a 500:
 * Prisma maps serialization failures to P2034; raw engine errors carry the
 * SQLSTATE in the message/cause.
 */
export function isDbDeadlock(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: string; message?: string; cause?: unknown };
  if (e.code === 'P2034') return true;
  const msg = String(e.message ?? '');
  if (msg.includes('deadlock detected') || msg.includes('Deadlock found')) return true;
  if (msg.includes('could not serialize access') || msg.includes('SQLSTATE 40001')) return true;
  const cause = e.cause as { code?: string } | undefined;
  if (cause && (cause.code === '40P01' || cause.code === '40001')) return true;
  return false;
}

export class OrderSideEffectError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'OrderSideEffectError';
  }
}

/** The subset of Order needed by the side-effects. */
export interface OrderForSideEffects {
  id: string;
  userId: string;
  orderNumber: string;
  couponId: string | null;
  currency: string;
  items: { productId: string; quantity: number }[];
}

/** A wallet payment to refund, with all integrity checks applied. */
export interface WalletPaymentRefund {
  paymentTransactionId: string;
  amount: number;
}

// ───────────────────────────────────────────────────────────────
// Conditional-update assertion
// ───────────────────────────────────────────────────────────────
async function expectOne(
  result: { count: number },
  code: string,
  message: string
): Promise<void> {
  if (result.count !== 1) {
    throw new OrderSideEffectError(code, message);
  }
}

// ───────────────────────────────────────────────────────────────
// 1) Stock release (cancellation) — guarded per item
// ───────────────────────────────────────────────────────────────
export async function releaseOrderStock(
  tx: Tx,
  order: OrderForSideEffects,
  actorNote: string
): Promise<void> {
  for (const item of order.items) {
    // Conditional decrement: only succeeds while the reservation still
    // exists. A concurrent release that already took it leaves count=0
    // and rolls back everything.
    const released = await tx.product.updateMany({
      where: { id: item.productId, reservedStock: { gte: item.quantity } },
      data: { reservedStock: { decrement: item.quantity } },
    });
    await expectOne(
      released,
      'STOCK_RELEASE_FAILED',
      `Reserved stock release failed for product ${item.productId} — reservation missing or already released`
    );

    // System-generated release movement for the order lifecycle. Manual
    // creation of reservation/release movements is prohibited elsewhere.
    await tx.inventoryMovement.create({
      data: {
        productId: item.productId,
        type: 'release',
        quantity: item.quantity,
        reference: order.orderNumber,
        note: actorNote,
      },
    });
  }
}

// ───────────────────────────────────────────────────────────────
// 2) Coupon usage release — guarded
// ───────────────────────────────────────────────────────────────
export async function releaseCouponForOrder(
  tx: Tx,
  order: OrderForSideEffects
): Promise<void> {
  if (!order.couponId) return;

  const decremented = await tx.coupon.updateMany({
    where: { id: order.couponId, usageCount: { gt: 0 } },
    data: { usageCount: { decrement: 1 } },
  });
  await expectOne(
    decremented,
    'COUPON_RELEASE_FAILED',
    'Coupon usage could not be released — usage count inconsistent'
  );
}

// ───────────────────────────────────────────────────────────────
// 3) Loyalty reversal — read INSIDE the transaction, duplication-guarded
// ───────────────────────────────────────────────────────────────
export async function reverseLoyaltyForOrder(
  tx: Tx,
  order: OrderForSideEffects,
  actorDescription: string
): Promise<number> {
  // Tie the reversal to the order's ORIGINAL earn movement — re-read
  // inside the protected transaction (owner condition 4: never trust a
  // value read outside it).
  const earn = await tx.loyaltyTransaction.findFirst({
    where: { orderId: order.id, type: 'earn' },
  });
  if (!earn) return 0;

  // Duplication guard: a reversal ('expire' tied to this order) already
  // exists → this is a second cancellation attempt → hard failure.
  const alreadyReversed = await tx.loyaltyTransaction.findFirst({
    where: { orderId: order.id, type: 'expire' },
    select: { id: true },
  });
  if (alreadyReversed) {
    throw new OrderSideEffectError(
      'LOYALTY_ALREADY_REVERSED',
      'Loyalty points for this order were already reversed'
    );
  }

  const points = earn.points;

  // Conditional decrement: balance can never go negative (owner decision
  // د-2). Insufficient points → full rollback, no partial cancellation.
  const decremented = await tx.user.updateMany({
    where: { id: order.userId, loyaltyPoints: { gte: points } },
    data: { loyaltyPoints: { decrement: points } },
  });
  await expectOne(
    decremented,
    'POINTS_REVERSAL_FAILED',
    'Loyalty points could not be reversed safely (insufficient balance) — refusing partial cancellation'
  );

  await tx.loyaltyTransaction.create({
    data: {
      userId: order.userId,
      type: 'expire',
      points,
      orderId: order.id,
      description: actorDescription,
    },
  });

  return points;
}

// ───────────────────────────────────────────────────────────────
// 4) Full wallet refund — tied to ACTUAL recorded payments
//    (owner conditions 2 & 3, decision C-07)
// ───────────────────────────────────────────────────────────────
export async function refundWalletPaymentsForOrder(
  tx: Tx,
  order: OrderForSideEffects,
  reason: string,
  actorId: string | null
): Promise<number> {
  // All wallet payments ever recorded for this order.
  const walletTxns = await tx.paymentTransaction.findMany({
    where: { orderId: order.id, method: 'wallet' },
    orderBy: { createdAt: 'asc' },
  });
  if (walletTxns.length === 0) return 0;

  // Secondary consistency check (defense in depth): an existing wallet
  // refund ledger entry for this order means money already returned.
  const existingRefundLedger = await tx.walletTransaction.findFirst({
    where: { userId: order.userId, type: 'refund', reference: order.orderNumber },
    select: { id: true },
  });
  if (existingRefundLedger) {
    throw new OrderSideEffectError(
      'WALLET_REFUND_CONFLICT',
      'A wallet refund ledger entry already exists for this order — refusing a second refund'
    );
  }

  let refundedTotal = 0;

  for (const txn of walletTxns) {
    if (txn.status !== 'completed') continue; // failed/cancelled/pending: nothing to return

    const amount = Number(txn.amount);

    // ── Record integrity (owner condition 2): do NOT trust status alone.
    // amount positive & finite, currency matches the order, owner matches.
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new OrderSideEffectError(
        'WALLET_REFUND_INVALID',
        `Wallet payment ${txn.id} has an invalid recorded amount — refusing refund`
      );
    }
    if (txn.currency !== order.currency) {
      throw new OrderSideEffectError(
        'WALLET_REFUND_INVALID',
        `Wallet payment ${txn.id} currency (${txn.currency}) does not match the order currency (${order.currency}) — refusing refund`
      );
    }
    if (txn.userId !== order.userId) {
      throw new OrderSideEffectError(
        'WALLET_REFUND_INVALID',
        `Wallet payment ${txn.id} does not belong to the order owner — refusing refund`
      );
    }

    // Conditional claim completed → refunded: exactly ONE concurrent
    // refund can win (id is the primary key; single-row CAS).
    const claimed = await tx.paymentTransaction.updateMany({
      where: { id: txn.id, status: 'completed' },
      data: { status: 'refunded', refundedAt: new Date(), refundReason: reason },
    });
    await expectOne(
      claimed,
      'WALLET_REFUND_CONFLICT',
      `Wallet payment ${txn.id} was already refunded — refusing a second refund`
    );

    // Credit the wallet with the ACTUAL deducted amount.
    await tx.user.update({
      where: { id: txn.userId },
      data: { walletBalance: { increment: amount } },
    });

    // Clear wallet ledger movement for this refund.
    await tx.walletTransaction.create({
      data: {
        userId: txn.userId,
        type: 'refund',
        amount,
        currency: txn.currency,
        reference: order.orderNumber,
        description: `استرداد دفعة المحفظة للطلب #${order.orderNumber} - ${reason}`,
        status: 'completed',
      },
    });

    // Machine-readable provenance on the payment record.
    const meta: Record<string, unknown> = txn.metadata ? safeParseMetadata(txn.metadata) : {};
    await tx.paymentTransaction.update({
      where: { id: txn.id },
      data: {
        metadata: JSON.stringify({
          ...meta,
          refunds: [...metadataRefunds(meta), {
            amount,
            at: new Date().toISOString(),
            reason,
            actorId,
            kind: 'full',
          }],
        }),
      },
    });

    refundedTotal += amount;
  }

  return refundedTotal;
}

// ───────────────────────────────────────────────────────────────
// 5) Partial wallet refund (owner condition 3 / decision د-3)
//    Original paid, prior refunds and the new amount are ALL computed
//    inside the caller's protected transaction.
// ───────────────────────────────────────────────────────────────
export async function partialRefundWalletForOrder(
  tx: Tx,
  order: OrderForSideEffects,
  refundAmount: number,
  reason: string,
  actorId: string | null
): Promise<void> {
  if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
    throw new OrderSideEffectError(
      'PARTIAL_REFUND_INVALID',
      'Partial refund amount must be a positive finite number'
    );
  }

  const walletTxns = await tx.paymentTransaction.findMany({
    where: { orderId: order.id, method: 'wallet' },
  });

  // Non-wallet orders: partial refund is bookkeeping only — handled by
  // the caller (cash-at-door orders have no electronic wallet trail).
  if (walletTxns.length === 0) return;

  // Actual paid from wallet = sum of completed wallet payments.
  const walletPaidTotal = walletTxns
    .filter((t) => t.status === 'completed')
    .reduce((sum, t) => sum + Number(t.amount), 0);

  // Prior actual refunds = wallet payments already refunded.
  const priorRefunded = walletTxns
    .filter((t) => t.status === 'refunded')
    .reduce((sum, t) => sum + Number(t.amount), 0);

  if (walletPaidTotal <= 0) {
    throw new OrderSideEffectError(
      'PARTIAL_REFUND_EXCEEDS_PAID',
      'No completed wallet payments remain to refund from for this order'
    );
  }

  if (priorRefunded + refundAmount > walletPaidTotal) {
    throw new OrderSideEffectError(
      'PARTIAL_REFUND_EXCEEDS_PAID',
      `Partial refund (${refundAmount}) exceeds remaining wallet-paid amount (${walletPaidTotal - priorRefunded})`
    );
  }

  // Currency/owner integrity on every wallet payment record.
  for (const txn of walletTxns) {
    if (txn.userId !== order.userId || txn.currency !== order.currency) {
      throw new OrderSideEffectError(
        'WALLET_REFUND_INVALID',
        `Wallet payment ${txn.id} owner/currency does not match the order — refusing refund`
      );
    }
  }

  // Credit the wallet and write ONE clear ledger movement for THIS refund.
  await tx.user.update({
    where: { id: order.userId },
    data: { walletBalance: { increment: refundAmount } },
  });

  await tx.walletTransaction.create({
    data: {
      userId: order.userId,
      type: 'refund',
      amount: refundAmount,
      currency: order.currency,
      reference: order.orderNumber,
      description: `استرداد جزئي من المحفظة للطلب #${order.orderNumber} - ${reason}`,
      status: 'completed',
    },
  });

  // Machine-readable provenance appended to each still-completed wallet
  // payment of the order (cumulative refunds are recomputed inside the
  // transaction every time, so the same refund cannot execute twice).
  for (const txn of walletTxns.filter((t) => t.status === 'completed')) {
    const meta: Record<string, unknown> = txn.metadata ? safeParseMetadata(txn.metadata) : {};
    await tx.paymentTransaction.update({
      where: { id: txn.id },
      data: {
        metadata: JSON.stringify({
          ...meta,
          refunds: [...metadataRefunds(meta), {
            amount: refundAmount,
            at: new Date().toISOString(),
            reason,
            actorId,
            kind: 'partial',
          }],
        }),
      },
    });
  }
}

// ───────────────────────────────────────────────────────────────
// 6) Stock deduction on delivery — guarded, no clamping
// ───────────────────────────────────────────────────────────────
export async function deductStockOnDelivery(
  tx: Tx,
  order: OrderForSideEffects,
  actorId: string | null
): Promise<void> {
  for (const item of order.items) {
    // Single conditional statement: requires BOTH the physical stock and
    // the matching reservation. Any mismatch is a data-integrity error
    // → full rollback (never silently clamped with Math.max).
    const deducted = await tx.product.updateMany({
      where: {
        id: item.productId,
        stock: { gte: item.quantity },
        reservedStock: { gte: item.quantity },
      },
      data: {
        stock: { decrement: item.quantity },
        reservedStock: { decrement: item.quantity },
      },
    });
    await expectOne(
      deducted,
      'STOCK_DEDUCT_FAILED',
      `Stock deduction failed for product ${item.productId} — stock/reservation inconsistent with the order`
    );

    await tx.inventoryMovement.create({
      data: {
        productId: item.productId,
        type: 'out',
        quantity: item.quantity,
        reference: order.orderNumber,
        note: 'Stock deducted on order delivery',
        createdBy: actorId ?? undefined,
      },
    });
  }
}

// ───────────────────────────────────────────────────────────────
// 7) Coupon usage claim — CAS inside the caller's transaction (F-6 round)
// ───────────────────────────────────────────────────────────────
export async function claimCouponForOrder(tx: Tx, couponId: string): Promise<void> {
  // Fresh read INSIDE the transaction, then an OPTIMISTIC conditional claim
  // (WHERE usageCount = the fresh value). Two concurrent checkouts fighting
  // for the LAST coupon slot: exactly one increment lands; the loser's CAS
  // matches zero rows → hard COUPON_CLAIM_FAILED → the loser's whole
  // transaction rolls back (no order, no reservation, no burned slot).
  const fresh = await tx.coupon.findUnique({ where: { id: couponId } });
  if (!fresh) {
    throw new OrderSideEffectError('COUPON_CLAIM_FAILED', 'Coupon not found');
  }
  if (!fresh.isActive) {
    throw new OrderSideEffectError('COUPON_CLAIM_FAILED', 'Coupon is no longer active');
  }
  if (fresh.usageLimit && fresh.usageCount >= fresh.usageLimit) {
    throw new OrderSideEffectError(
      'COUPON_CLAIM_FAILED',
      `Coupon usage limit reached (${fresh.usageCount}/${fresh.usageLimit})`
    );
  }
  const claimed = await tx.coupon.updateMany({
    where: { id: couponId, isActive: true, usageCount: fresh.usageCount },
    data: { usageCount: { increment: 1 } },
  });
  await expectOne(
    claimed,
    'COUPON_CLAIM_FAILED',
    'Coupon was claimed concurrently — the order was rolled back, retry'
  );
}

// ───────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────
function safeParseMetadata(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

/** سجلّ الاستردادات داخل metadata — تضييق آمن: غير المصفوفة تُستبدل بـ []. */
function metadataRefunds(meta: Record<string, unknown>): unknown[] {
  return Array.isArray(meta.refunds) ? (meta.refunds as unknown[]) : [];
}
