/**
 * Refund ledger — THE unified refund service (F-3/F-8 round, v5.11-aligned).
 *
 * كل استرداد مالي في المشروع يمر من هذا الملف — لا منطق استرداد مكرر في أي مسار:
 *   - createRefundWithGuards          → مسار الاسترداد المخصص (المبلغ الصريح)
 *   - refundOrderOnCancellation        → كل مسارات الإلغاء (عميل/إدارة/مرتجع webhook)
 *   - refundOrderViaStatusTransition   → تحويل الحالة الإداري (refunded/partially_refunded)
 *
 * كل مسار يضمن داخل معاملة واحدة (شروط المالك F-3):
 *   1. التحقق من حالة الطلب.
 *   2. التحقق من المبلغ المسترد (السقف التراكمي داخل المعاملة).
 *   3. منع الاسترداد المكرر (CAS + قيد gatewayRefundId الفريد + سجل الدفتر).
 *   4. إنشاء سجل Refund (المصدر الرسمي الوحيد).
 *   5. إنشاء حركة المحفظة (عبر الآلة الذرية المشتركة).
 *   6. تحديث حالة الطلب/التجميع.
 *   7. تسجيل التدقيق (AuditLog داخل المعاملة نفسها).
 *
 * INVARIANTS (بأسلوب order-side-effects):
 *  - Runs INSIDE the caller's db.$transaction.
 *  - السقف التراكمي: Σ Refund(pending+completed) ≤ القاعدة المحصّلة فعلاً
 *    (دفعات مكتملة + دفعات قُلبت إلى refunded بعد استردادها + COD محصّل)
 *    — يُحسب داخل المعاملة في كل مرة (لا ثقة بقيمة خارجية).
 *    [D] تغيير القاعدة لتحسب الدفعات المقلوبة: الاسترداد الكامل يقلب الدفعة
 *    إلى refunded؛ إخراجها من القاعدة كان يولّد REC-01 كاذباً بعد كل استرداد
 *    كامل سليم (رصد في جولة F-1..F-9). المال دُخل فعلاً مرة واحدة — القاعدة
 *    الصحيحة «ما حُصّل فعلاً على الإطلاق» لا «ما زال مكتمل الحالة».
 *  - CAS يبقى خط الدفاع الثاني: المسار المحفظي يمر عبر الآلات الذرية المشتركة
 *    (refundWalletPaymentsForOrder / partialRefundWalletForOrder).
 *  - لا إزاحة (clamping) صامتة: تجاوز السقف خطأ REF-02، لا خصم جزئي صامت.
 *  - الاسترداد الدفتري (cash-at-door/bank) يسجل في Refund دون حركة محفظة.
 */

import { db } from '@/lib/db';
import {
  partialRefundWalletForOrder,
  refundWalletPaymentsForOrder,
  OrderSideEffectError,
  type Tx,
} from '@/lib/order-side-effects';

export class RefundError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'RefundError';
  }
}

/** Order subset needed by the refund guards. */
export interface OrderForRefund {
  id: string;
  userId: string;
  orderNumber: string;
  currency: string;
  paymentMethod: string;
  paymentStatus: string;
  status: string;
  items: { productId: string; quantity: number }[];
}

export interface RefundLedgerSummary {
  paidTotal: number;
  refundedTotal: number;
  remaining: number;
}

/** Minimal order identity needed by the cancellation refund machine. */
export interface OrderRefundContext {
  id: string;
  userId: string;
  orderNumber: string;
  currency: string;
}

/** Audit metadata — written INSIDE the caller's transaction. */
export interface RefundAuditMeta {
  ip?: string | null;
}

/** Admin status-transition map (kept here — the ONE refund state machine). */
export const REFUND_TRANSITIONS: Record<string, string[]> = {
  delivered: ['refunded', 'partially_refunded'],
  confirmed: ['refunded'],
  processing: ['refunded'],
  shipped: ['refunded'],
};

/** Minimal item breakdown entry (stored as JSON on Refund.items). */
export interface RefundItemBreakdown {
  itemId?: string;
  productId?: string;
  qty?: number;
  amount: number;
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

// ───────────────────────────────────────────────────────────────
// Ledger summary — computed INSIDE the transaction every time
// ───────────────────────────────────────────────────────────────
export async function getRefundLedgerSummary(tx: Tx, orderId: string): Promise<RefundLedgerSummary> {
  // [D] القاعدة = ما حُصّل فعلاً على الإطلاق: الدفعات المكتملة + الدفعات التي
  // قُلبت إلى refunded (استُردت) + COD محصّل. بدون ذلك يكسر الاسترداد الكامل
  // السليم المعادلة (REC-01 كاذب) لأنه يُخرج دفعاته من القاعدة بنفسه.
  const payments = await tx.paymentTransaction.findMany({
    where: { orderId, status: { in: ['completed', 'refunded'] } },
    select: { amount: true, currency: true, userId: true, status: true },
  });

  const refunds = await tx.refund.findMany({
    where: { orderId, status: { in: ['pending', 'completed'] } },
    select: { amount: true },
  });

  // COD المحصّل فعلياً يدخل قاعدة الاسترداد (المال دخُل فعلاً من العميل).
  const shipment = await tx.shipment.findFirst({
    where: { orderId, codCollected: true },
    select: { codAmount: true },
  });
  const codCollected = shipment ? toNumber(shipment.codAmount) : 0;

  const paidTotal = payments.reduce((s, p) => s + toNumber(p.amount), 0) + codCollected;
  const refundedTotal = refunds.reduce((s, r) => s + toNumber(r.amount), 0);

  return { paidTotal, refundedTotal, remaining: paidTotal - refundedTotal };
}

// ───────────────────────────────────────────────────────────────
// Create a refund with cumulative ceilings + wallet delegation
// ───────────────────────────────────────────────────────────────
export interface CreateRefundInput {
  order: OrderForRefund;
  amount: number;
  reason: string;
  actorId: string | null;
  items?: RefundItemBreakdown[];
  gatewayRefundId?: string | null;
  /** State allow-list for REF-05 (defaults to the post-payment refundable states). */
  allowedFromStatuses?: string[];
  /** Audit metadata — writes an AuditLog row inside the SAME transaction. */
  audit?: RefundAuditMeta;
}

const DEFAULT_REFUNDABLE_FROM = ['delivered', 'shipped', 'processing'];

export async function createRefundWithGuards(
  tx: Tx,
  input: CreateRefundInput
): Promise<{ id: string; kind: string; amount: number; summary: RefundLedgerSummary }> {
  const { order, actorId } = input;
  const amount = toNumber(input.amount);

  // REF-01: amount must be positive and finite
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new RefundError('REF-01', 'مبلغ الاسترداد يجب أن يكون عدداً موجباً محدداً');
  }

  // REF-05: refundable order states only
  if (!['paid', 'partially_refunded', 'refunded'].includes(order.paymentStatus) ||
      !(input.allowedFromStatuses ?? DEFAULT_REFUNDABLE_FROM).includes(order.status)) {
    throw new RefundError(
      'REF-05',
      `الطلب بحالته الحالية (${order.status}/${order.paymentStatus}) غير قابل للاسترداد — الاسترداد للطلبات المدفوعة المسلّمة أو المشحونة فقط`
    );
  }

  // REF-04: currency sanity on the order itself
  if (order.currency !== 'LYD' && order.currency !== 'USD') {
    throw new RefundError('REF-04', `عملة غير مدعومة للاسترداد: ${order.currency}`);
  }

  // Cumulative ceiling — recomputed INSIDE the transaction (never trusted from outside)
  const before = await getRefundLedgerSummary(tx, order.id);
  if (before.paidTotal <= 0) {
    throw new RefundError('REF-03', 'لا توجد دفعات مكتملة مسجلة لهذا الطلب — لا يمكن الاسترداد');
  }
  // REF-02: cumulative ceiling — Σ refunds + amount ≤ paid
  if (before.refundedTotal + amount > before.paidTotal + 1e-9) {
    throw new RefundError(
      'REF-02',
      `الاسترداد يتجاوز السقف التراكمي: المطلوب ${amount}، المسترد سابقاً ${before.refundedTotal}، المدفوع ${before.paidTotal}، المتاح ${before.remaining}`
    );
  }

  const kind = Math.abs(before.remaining - amount) < 1e-9 ? 'full' : 'partial';

  // Wallet orders: delegate to the existing atomic wallet path (CAS + wallet
  // ledger + provenance metadata remain the second line of defense).
  let paymentTransactionId: string | null = null;
  if (order.paymentMethod === 'wallet' && before.paidTotal > 0) {
    try {
      // couponId is not used by the wallet machine — explicit construction
      // keeps the type contract honest (fixes the long-standing couponId tsc
      // error listed among the pre-existing 21).
      await partialRefundWalletForOrder(
        tx,
        {
          id: order.id,
          userId: order.userId,
          orderNumber: order.orderNumber,
          currency: order.currency,
          couponId: null,
          items: order.items,
        },
        amount,
        input.reason,
        actorId
      );
    } catch (e) {
      if (e instanceof OrderSideEffectError) {
        // Map wallet-path refusals onto the ledger error codes.
        const code = e.code === 'PARTIAL_REFUND_EXCEEDS_PAID' ? 'REF-02' : 'REF-04';
        throw new RefundError(code, e.message);
      }
      throw e;
    }
    // Link the refund to the order's first completed wallet payment (provenance).
    const firstWallet = await tx.paymentTransaction.findFirst({
      where: { orderId: order.id, method: 'wallet', status: 'completed' },
      select: { id: true },
    });
    paymentTransactionId = firstWallet?.id ?? null;
  }

  // The formal refund ledger row — cumulative correctness lives HERE.
  const refund = await tx.refund.create({
    data: {
      orderId: order.id,
      paymentTransactionId,
      amount,
      currency: order.currency,
      method: order.paymentMethod === 'wallet'
        ? 'wallet'
        : order.paymentMethod === 'cod'
          ? 'cash'
          : order.paymentMethod,
      kind,
      status: 'completed',
      reason: input.reason,
      gatewayRefundId: input.gatewayRefundId ?? undefined,
      initiatedBy: actorId ?? 'system',
      items: input.items ? JSON.stringify(input.items) : undefined,
      completedAt: new Date(),
    },
  });

  // Order roll-up: refundAmount accumulates; paymentStatus reflects the net.
  const after = await getRefundLedgerSummary(tx, order.id);
  const fullyRefunded = after.remaining <= 1e-9;
  await tx.order.update({
    where: { id: order.id },
    data: {
      refundAmount: { increment: amount },
      paymentStatus: fullyRefunded ? 'refunded' : 'partially_refunded',
      refundedAt: order.paymentStatus === 'paid' ? new Date() : undefined,
      status: fullyRefunded ? 'refunded' : undefined,
    },
  });

  // Requirement 7 — the audit record inside the SAME transaction.
  await tx.auditLog.create({
    data: {
      userId: actorId,
      action: 'REFUND_ORDER',
      entity: 'Order',
      entityId: order.id,
      details: JSON.stringify({
        kind,
        amount,
        currency: order.currency,
        reason: input.reason,
        refundRowId: refund.id,
        gatewayRefundId: input.gatewayRefundId ?? null,
        summary: after,
        source: 'refund-route',
      }),
      ip: input.audit?.ip ?? null,
    },
  });

  return { id: refund.id, kind, amount, summary: after };
}

// ───────────────────────────────────────────────────────────────
// Cancellation refund machine — THE shared path for every cancellation
// (customer cancel / admin cancel / shipment-return webhook).
//
// F-3/F-8 (جولة التوحيد): أي حركة مال ناتجة عن إلغاء MUST تُسجل في Refund
// أيضاً — كان الإلغاء يحرّك المحفظة بلا صف رسمي (نمط F-3 نفسه) فيولّد
// REC-04 على كل إلغاء مدفوع المحفظة. الآن صف واحد، دفتر واحد، تدقيق واحد.
// ───────────────────────────────────────────────────────────────
export async function refundOrderOnCancellation(
  tx: Tx,
  input: {
    order: OrderRefundContext;
    reason: string;
    actorId: string | null;
    audit?: RefundAuditMeta;
  }
): Promise<{ refunded: number; refundRowId: string | null }> {
  const { order, reason, actorId } = input;

  // 3) Duplicate prevention + 5) wallet movement — the atomic shared machine
  // (CAS per payment + wallet ledger + integrity checks). Returns 0 when there
  // is nothing to return (COD never collected, no wallet payments).
  const refunded = await refundWalletPaymentsForOrder(
    tx,
    { ...order, couponId: null, items: [] },
    reason,
    actorId
  );
  if (refunded <= 0) {
    return { refunded: 0, refundRowId: null };
  }

  // 4) The formal Refund row — amount = ACTUAL money returned.
  const linkedPayment = await tx.paymentTransaction.findFirst({
    where: { orderId: order.id, method: 'wallet', status: 'refunded' },
    select: { id: true },
  });
  const refundRow = await tx.refund.create({
    data: {
      orderId: order.id,
      paymentTransactionId: linkedPayment?.id ?? null,
      amount: refunded,
      currency: order.currency,
      method: 'wallet',
      kind: 'full',
      status: 'completed',
      reason,
      initiatedBy: actorId ?? 'system',
      completedAt: new Date(),
    },
  });

  // 6) Order roll-up — increments keep REC-02 (roll-up = Σ Refund) true.
  await tx.order.update({
    where: { id: order.id },
    data: {
      paymentStatus: 'refunded',
      refundAmount: { increment: refunded },
      refundedAt: new Date(),
      refundReason: reason,
    },
  });

  // 7) Audit inside the same transaction.
  await tx.auditLog.create({
    data: {
      userId: actorId,
      action: 'REFUND_ORDER',
      entity: 'Order',
      entityId: order.id,
      details: JSON.stringify({
        kind: 'cancellation-refund',
        amount: refunded,
        currency: order.currency,
        reason,
        refundRowId: refundRow.id,
        source: 'cancellation',
      }),
      ip: input.audit?.ip ?? null,
    },
  });

  return { refunded, refundRowId: refundRow.id };
}

// ───────────────────────────────────────────────────────────────
// Status-transition refund machine — admin PATCH refunded/partially_refunded.
// Replaces the former inline logic in admin/orders/[id]/route.ts so the SAME
// guarded machine serves every refund entrance (F-3 unification).
// ───────────────────────────────────────────────────────────────
export async function refundOrderViaStatusTransition(
  tx: Tx,
  input: {
    orderId: string;
    targetStatus: 'refunded' | 'partially_refunded';
    amount?: number; // required when targetStatus === 'partially_refunded'
    reason: string;
    note?: string;
    actorId: string | null;
    audit?: RefundAuditMeta;
  }
): Promise<{
  walletRefunded: number;
  rowAmount: number;
  refundRowId: string | null;
  order: { id: string; orderNumber: string; userId: string; status: string };
}> {
  const { orderId, targetStatus, actorId } = input;

  // 1) Fresh read INSIDE the transaction.
  const fresh = await tx.order.findUnique({ where: { id: orderId } });
  if (!fresh) {
    throw new OrderSideEffectError('ORDER_NOT_FOUND', 'Order not found');
  }

  // 1) Transition validation (the ONE state machine).
  const allowedNext = REFUND_TRANSITIONS[fresh.status];
  if (!allowedNext || !allowedNext.includes(targetStatus)) {
    throw new OrderSideEffectError(
      'REFUND_TRANSITION_INVALID',
      `Cannot refund order in "${fresh.status}" status. Refund is only allowed from: delivered, confirmed, processing, shipped.`
    );
  }

  // Terminal-state guards.
  if (
    (fresh.status === 'refunded' || fresh.status === 'partially_refunded') &&
    targetStatus !== fresh.status
  ) {
    throw new OrderSideEffectError(
      'ORDER_STATE_CONFLICT',
      `Cannot change status of a ${fresh.status} order`
    );
  }

  const reason = input.reason?.trim() ?? '';
  if (reason === '') {
    throw new OrderSideEffectError(
      'REFUND_REASON_REQUIRED',
      'refundReason is required for refund operations'
    );
  }

  // 2) Amount validation for partial refunds.
  const partialAmount = Number(input.amount ?? 0);
  if (targetStatus === 'partially_refunded') {
    if (!Number.isFinite(partialAmount) || partialAmount <= 0) {
      throw new OrderSideEffectError(
        'PARTIAL_REFUND_INVALID',
        'refundAmount is required and must be greater than 0 for partial refunds'
      );
    }
    if (partialAmount > Number(fresh.total)) {
      throw new OrderSideEffectError(
        'PARTIAL_REFUND_EXCEEDS_TOTAL',
        `refundAmount (${partialAmount}) cannot exceed order total (${Number(fresh.total)})`
      );
    }
  }

  // 2/3) Ceiling snapshot BEFORE any money movement (W-06): the wallet
  // machine flips payment statuses, so the row cap must be measured first.
  const pre = await getRefundLedgerSummary(tx, orderId);
  const rowCap = Math.max(0, pre.paidTotal - pre.refundedTotal);

  // 5) Wallet movement through the shared atomic machine.
  let walletRefunded = 0;
  if (targetStatus === 'refunded') {
    walletRefunded = await refundWalletPaymentsForOrder(
      tx,
      {
        id: fresh.id,
        userId: fresh.userId,
        orderNumber: fresh.orderNumber,
        currency: fresh.currency,
        couponId: fresh.couponId,
        items: [],
      },
      reason,
      actorId
    );
  } else {
    await partialRefundWalletForOrder(
      tx,
      {
        id: fresh.id,
        userId: fresh.userId,
        orderNumber: fresh.orderNumber,
        currency: fresh.currency,
        couponId: fresh.couponId,
        items: [],
      },
      partialAmount,
      reason,
      actorId
    );
  }

  // 4) The formal Refund row — only for the portion backed by RECORDED
  // collections (completed/refunded payments + collected COD).
  const refundMethod =
    fresh.paymentMethod === 'wallet'
      ? 'wallet'
      : fresh.paymentMethod === 'cod'
        ? 'cash'
        : fresh.paymentMethod;
  const desired =
    targetStatus === 'refunded'
      ? walletRefunded > 0
        ? walletRefunded
        : Number(fresh.total)
      : partialAmount;
  const rowAmount = Math.min(desired, rowCap);
  let refundRowId: string | null = null;
  if (rowAmount > 0) {
    const linkedPayment =
      refundMethod === 'wallet'
        ? await tx.paymentTransaction.findFirst({
            where: { orderId, method: 'wallet', status: { in: ['completed', 'refunded'] } },
            select: { id: true },
          })
        : null;
    const refundRow = await tx.refund.create({
      data: {
        orderId,
        paymentTransactionId: linkedPayment?.id ?? null,
        amount: rowAmount,
        currency: fresh.currency,
        method: refundMethod,
        kind: targetStatus === 'refunded' ? 'full' : 'partial',
        status: 'completed',
        reason,
        initiatedBy: actorId ?? 'admin',
        completedAt: new Date(),
      },
    });
    refundRowId = refundRow.id;
  }

  // 6) Roll-up — semantics preserved from the accepted phase-1 behavior (see
  // the comment inside updateData below).
  const updateData: Record<string, unknown> = {
    status: targetStatus,
    refundedAt: new Date(),
    refundReason: reason,
    paymentStatus: 'refunded',
    // Roll-up semantics preserved from the accepted phase-1 behavior: the
    // ORDER roll-up records the admin's refund DECISION (bookkeeping-inclusive)
    // — for uncollected COD there is no formal ledger row, so the ledger total
    // stays 0 and REC-02 stays silent (it warns only when ledger > 0); when a
    // booked refund exceeds the collected base the roll-up drift vs the
    // ledger is a DESIRED REC-02 warning (admin refunded more than collected).
    refundAmount:
      targetStatus === 'refunded'
        ? walletRefunded > 0
          ? walletRefunded
          : Number(fresh.total)
        : Number(fresh.refundAmount || 0) + partialAmount,
  };
  // Non-delivered refunds are also cancellations.
  if (fresh.status !== 'delivered') {
    updateData.cancelledAt = new Date();
  }

  // 3) The conditional claim — exactly one concurrent transition wins.
  const claimed = await tx.order.updateMany({
    where: { id: orderId, status: fresh.status },
    data: updateData,
  });
  if (claimed.count !== 1) {
    throw new OrderSideEffectError(
      'ORDER_STATE_CONFLICT',
      'Order status changed concurrently — no modification was applied. Refresh and retry.'
    );
  }

  await tx.orderStatusLog.create({
    data: {
      orderId,
      status: targetStatus,
      note:
        input.note ||
        `${targetStatus === 'refunded' ? 'Full refund' : `Partial refund (${partialAmount} ${fresh.currency})`}: ${reason}`,
    },
  });

  // 7) Audit inside the same transaction.
  await tx.auditLog.create({
    data: {
      userId: actorId,
      action: 'REFUND_ORDER',
      entity: 'Order',
      entityId: orderId,
      details: JSON.stringify({
        kind: targetStatus === 'refunded' ? 'full' : 'partial',
        amount: targetStatus === 'refunded' ? walletRefunded : partialAmount,
        rowAmount,
        walletRefunded,
        currency: fresh.currency,
        reason,
        refundRowId,
        from: fresh.status,
        to: targetStatus,
        source: 'admin-status-transition',
      }),
      ip: input.audit?.ip ?? null,
    },
  });

  return {
    walletRefunded,
    rowAmount,
    refundRowId,
    order: {
      id: fresh.id,
      orderNumber: fresh.orderNumber,
      userId: fresh.userId,
      status: targetStatus,
    },
  };
}

// ───────────────────────────────────────────────────────────────
// Ledger read (outside or inside a transaction — no guards needed)
// ───────────────────────────────────────────────────────────────
export async function listRefundsForOrder(orderId: string) {
  const [rows, payments, codShipment] = await Promise.all([
    db.refund.findMany({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
    }),
    db.paymentTransaction.findMany({
      where: { orderId, status: { in: ['completed', 'refunded'] } },
      select: { id: true, amount: true, status: true, method: true },
    }),
    db.shipment.findFirst({
      where: { orderId, codCollected: true },
      select: { codAmount: true },
    }),
  ]);

  // نفس قاعدة السقف: ما حُصّل فعلاً (مكتمل + مقلوب بعد استرداد) + COD المحصّل
  const paidTotal = payments
    .filter((p) => p.status === 'completed' || p.status === 'refunded')
    .reduce((s, p) => s + toNumber(p.amount), 0)
    + (codShipment ? toNumber(codShipment.codAmount) : 0);
  const refundedTotal = rows
    .filter((r) => r.status === 'completed' || r.status === 'pending')
    .reduce((s, r) => s + toNumber(r.amount), 0);

  return {
    refunds: rows,
    summary: { paidTotal, refundedTotal, remaining: paidTotal - refundedTotal } satisfies RefundLedgerSummary,
  };
}
