/**
 * Payment reconciliation — read-only discrepancy detector.
 *
 * فلسفة v5.11 نفسها: كشف لا إصلاح — التقرير يرفع الأعلام ولا يعالج شيئاً.
 * كل فحص يقرأ السجلات الرسمية ويقارن بين ثلاث طبقات:
 *   1) الدفعات الفعلية   (PaymentTransaction)
 *   2) سجل الاستردادات    (Refund — الكيان الرسمي)
 *   3) دفتر المحفظة       (WalletTransaction) + حالة الطلب والشحنة
 *
 * التصنيفات: error (خلل مالي يتطلب تدخلاً) / warning (انحراف سجلي)
 *             / info (استرداد قديم سابق للكيان، مدفوعات عالقة)
 */

import { db } from '@/lib/db';
import { classifyDatabase } from '@/lib/db-state';

export interface ReconciliationFinding {
  severity: 'error' | 'warning' | 'info';
  code: string;
  orderId?: string;
  detail: string;
}

export interface ReconciliationReport {
  checkedAt: string;
  checkedOrders: number;
  findings: ReconciliationFinding[];
  totals: {
    ordersWithPaidPayments: number;
    refundsLedgerTotal: number;
    walletLedgerRefundsTotal: number;
    codCollectedShipments: number;
    codCollectedAmount: number;
    /** R-17: العدد الكلي للمدفوعات المعلقة المتجاوزة المهلة (القائمة مقتطعة عند >REC08_MAX_LISTED) */
    stalePendingPayments: number;
  };
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export async function runPaymentReconciliation(): Promise<ReconciliationReport> {
  const findings: ReconciliationFinding[] = [];

  // Layer 1 vs Layer 2: الدفعات مقابل سجل الاستردادات (لكل طلب)
  const [payments, refunds, walletRefunds, shipments, orders] = await Promise.all([
    db.paymentTransaction.findMany({
      where: { status: { in: ['completed', 'refunded'] }, orderId: { not: null } },
      select: { orderId: true, amount: true, status: true, method: true, expiresAt: true },
    }),
    db.refund.findMany({
      where: { status: { in: ['completed', 'pending'] } },
      select: { orderId: true, amount: true, method: true, status: true },
    }),
    db.walletTransaction.findMany({
      where: { type: 'refund' },
      select: { reference: true, amount: true },
    }),
    db.shipment.findMany({
      where: { codCollected: true },
      select: { orderId: true, codAmount: true },
    }),
    db.order.findMany({
      select: {
        id: true,
        orderNumber: true,
        paymentStatus: true,
        status: true,
        paymentMethod: true,
        refundAmount: true,
        total: true,
      },
    }),
  ]);

  const paidByOrder = new Map<string, number>();
  // [D] F-3/F-8 round: the REC-01 base is money ACTUALLY collected EVER —
  // completed payments PLUS payments flipped to 'refunded' by a legitimate
  // full refund + collected COD. A full refund flips its own payments to
  // 'refunded'; excluding them made every legitimate full refund raise a
  // FALSE REC-01 (refunds > paid) in the next reconciliation cycle.
  for (const p of payments) {
    if ((!['completed', 'refunded'].includes(p.status)) || !p.orderId) continue;
    paidByOrder.set(p.orderId, (paidByOrder.get(p.orderId) ?? 0) + num(p.amount));
  }
  // COD المحصّل فعلاً يدخل قاعدة المدفوع (نفس قاعدة سقوف الاسترداد)
  for (const s of shipments) {
    if (s.orderId) {
      paidByOrder.set(s.orderId, (paidByOrder.get(s.orderId) ?? 0) + num(s.codAmount));
    }
  }

  const refundsByOrder = new Map<string, number>();
  const walletRefundsByOrder = new Map<string, number>();
  for (const r of refunds) {
    refundsByOrder.set(r.orderId, (refundsByOrder.get(r.orderId) ?? 0) + num(r.amount));
    if (r.method === 'wallet') {
      walletRefundsByOrder.set(r.orderId, (walletRefundsByOrder.get(r.orderId) ?? 0) + num(r.amount));
    }
  }

  const refundsLedgerTotal = refunds.reduce((s, r) => s + num(r.amount), 0);
  const walletLedgerRefundsTotal = walletRefunds.reduce((s, r) => s + num(r.amount), 0);

  // REC-01: سجل الاستردادات يتجاوز المدفوع (خطأ مالي صريح)
  for (const [orderId, refunded] of refundsByOrder) {
    const paid = paidByOrder.get(orderId) ?? 0;
    if (refunded > paid + 0.009) {
      findings.push({
        severity: 'error',
        code: 'REC-01',
        orderId,
        detail: `الاستردادات المسجلة (${refunded.toFixed(2)}) تتجاوز المدفوع (${paid.toFixed(2)}) — خلل مالي يتطلب مراجعة فورية`,
      });
    }
  }

  // REC-02: انحراف تراكمي — order.refundAmount ≠ Σ Refund
  for (const o of orders) {
    const ledger = refundsByOrder.get(o.id) ?? 0;
    const rollup = num(o.refundAmount);
    if (ledger > 0 && Math.abs(rollup - ledger) > 0.009) {
      findings.push({
        severity: 'warning',
        code: 'REC-02',
        orderId: o.id,
        detail: `انحراف التجميع: order.refundAmount=${rollup.toFixed(2)} بينما سجل الاستردادات=${ledger.toFixed(2)}`,
      });
    }
  }

  // REC-03: دفتر المحفظة مقابل سجل الاستردادات المحفظية (لكل طلب له صفوف Refund)
  const orderNumberById = new Map(orders.map((o) => [o.id, o.orderNumber]));
  const walletLedgerByOrderNumber = new Map<string, number>();
  for (const w of walletRefunds) {
    if (w.reference) {
      walletLedgerByOrderNumber.set(w.reference, (walletLedgerByOrderNumber.get(w.reference) ?? 0) + num(w.amount));
    }
  }
  for (const [orderId, walletFromLedger] of walletRefundsByOrder) {
    const orderNumber = orderNumberById.get(orderId);
    if (!orderNumber) continue;
    const walletFromWalletTxn = walletLedgerByOrderNumber.get(orderNumber) ?? 0;
    if (Math.abs(walletFromWalletTxn - walletFromLedger) > 0.009) {
      findings.push({
        severity: 'warning',
        code: 'REC-03',
        orderId,
        detail: `دفتر المحفظة (${walletFromWalletTxn.toFixed(2)}) لا يطابق سجل الاستردادات المحفظية (${walletFromLedger.toFixed(2)})`,
      });
    }
  }

  // REC-04: استردادات محفظة قديمة بلا صفوف Refund (سابقة للكيان — معلوماتية)
  for (const [orderNumber, amount] of walletLedgerByOrderNumber) {
    const orderId = [...orderNumberById.entries()].find(([, n]) => n === orderNumber)?.[0];
    if (orderId && !refundsByOrder.has(orderId)) {
      findings.push({
        severity: 'info',
        code: 'REC-04',
        orderId,
        detail: `استرداد محفظة قديم (${amount.toFixed(2)}) دون صف في سجل الاستردادات — سابق لإطلاق الكيان`,
      });
    }
  }

  // REC-05: شحنة COD محصّلة والطلب ليس مدفوعاً
  const orderById = new Map(orders.map((o) => [o.id, o]));
  let codCollectedShipments = 0;
  let codCollectedAmount = 0;
  for (const s of shipments) {
    codCollectedShipments += 1;
    codCollectedAmount += num(s.codAmount);
    const o = s.orderId ? orderById.get(s.orderId) : undefined;
    if (o && !['paid', 'refunded', 'partially_refunded'].includes(o.paymentStatus)) {
      findings.push({
        severity: 'error',
        code: 'REC-05',
        orderId: o.id,
        detail: `شحنة COD محصّلة (${num(s.codAmount).toFixed(2)}) بينما حالة دفع الطلب ${o.paymentStatus} — تُحصّل أموال بلا قيد دفع`,
      });
    }
  }

  // REC-10 (F-9): COD order DELIVERED but the collection was never CONFIRMED.
  // `delivered` alone is not proof of cash collection — the order stays
  // paymentStatus 'pending' until an explicit confirmation (carrier webhook
  // with codCollected=true, or an admin confirmation). This makes the
  // payment status, the order record and the reconciliation reports tell the
  // SAME story: goods delivered, cash trail still unproven. It is a warning
  // (the end-of-day settlement event may still arrive) — but it MUST be
  // resolved (confirmed or investigated) and never left silent.
  for (const o of orders) {
    if (
      o.paymentMethod === 'cod' &&
      o.status === 'delivered' &&
      !['paid', 'refunded', 'partially_refunded'].includes(o.paymentStatus)
    ) {
      findings.push({
        severity: 'warning',
        code: 'REC-10',
        orderId: o.id,
        detail: `طلب COD سُلّم دون تأكيد تحصيل — حالة الدفع ${o.paymentStatus}. يلزم تأكيد التحصيل (حدث ناقل صريح أو تأكيد إداري) أو المعالجة اليدوية`,
      });
    }
  }

  // REC-06: دفعة مكتملة والطلب ليس مدفوعاً (دفع يتيم)
  const ePaymentsOnlyByOrder = new Map<string, number>();
  for (const p of payments) {
    if (p.status !== 'completed' || !p.orderId) continue;
    ePaymentsOnlyByOrder.set(p.orderId, (ePaymentsOnlyByOrder.get(p.orderId) ?? 0) + num(p.amount));
  }
  for (const [orderId, paid] of ePaymentsOnlyByOrder) {
    const o = orderById.get(orderId);
    if (o && paid > 0 && !['paid', 'refunded', 'partially_refunded'].includes(o.paymentStatus)) {
      findings.push({
        severity: 'warning',
        code: 'REC-06',
        orderId,
        detail: `دفعات مكتملة (${paid.toFixed(2)}) بينما حالة دفع الطلب ${o.paymentStatus} — قيد دفع يتيم`,
      });
    }
  }

  // REC-07: دفعة قُلبت إلى refunded دون أي سجل استرداد (قلب قديم)
  const flippedPayments = payments.filter((p) => p.status === 'refunded' && p.orderId);
  for (const p of flippedPayments) {
    const orderId = p.orderId as string;
    if (!refundsByOrder.has(orderId) && !walletLedgerByOrderNumber.has(orderNumberById.get(orderId) ?? '')) {
      findings.push({
        severity: 'info',
        code: 'REC-07',
        orderId,
        detail: `دفعة قُلبت إلى refunded دون سجل استرداد — قلب قديم سابق للكيان`,
      });
    }
  }

  // REC-08: مدفوعات معلقة تجاوزت مهلتها
  // يشمل processing (رابط EzonePay أُنشئ ولم يُدفع خلال المهلة) — انتهاء
  // المهلة دون دفع يعني جلسة ميتة تُقلب failed عند أول استقصاء، لكن لا أحد
  // يستقصيها إن غادر المستخدم؛ الكشف هنا يضمن ظهورها في التقارير الدورية.
  const now = Date.now();
  const REC08_MAX_LISTED = 20; // R-17: حد العرض في القائمة — الاقتطاع يُعلن صراحة أدناه
  let stalePending = 0;
  for (const p of payments) {
    void p; // pending payments are not in this query — kept for symmetry
  }
  const pendingPayments = await db.paymentTransaction.findMany({
    where: { status: { in: ['pending', 'processing'] }, expiresAt: { not: null } },
    select: { orderId: true, expiresAt: true, amount: true, status: true, method: true },
  });
  for (const p of pendingPayments) {
    if (p.expiresAt && p.expiresAt.getTime() < now) {
      stalePending += 1;
      if (stalePending <= REC08_MAX_LISTED) {
        findings.push({
          severity: 'info',
          code: 'REC-08',
          orderId: p.orderId ?? undefined,
          detail: `دفعة معلقة (${num(p.amount).toFixed(2)}) تجاوزت مهلتها منذ ${p.expiresAt.toISOString()}`,
        });
      }
    }
  }

  // R-17: عند تجاوز الحد يُرفع علم اقتطاع صريح — لا قوائم مقتطعة صامتة
  if (stalePending > REC08_MAX_LISTED) {
    findings.push({
      severity: 'info',
      code: 'REC-08',
      detail: `اقتطاع: عُرض أول ${REC08_MAX_LISTED} دفعة معلقة متجاوزة المهلة من أصل ${stalePending} — العدد الكلي في totals.stalePendingPayments`,
    });
  }

  // REC-09: علم حالة القاعدة (خطة حماية البيانات + M-15): قاعدة فارغة/غير
  // مهيأة ترفع تحذيراً صريحاً في تقرير المطابقة، وفشل التصنيف يُعلن بوصفه
  // فشلاً — لا يُصنَّف EMPTY ولا «تطابقاً ناجحاً».
  const dbState = await classifyDatabase();
  if (dbState.state === 'UNINITIALIZED' || dbState.state === 'EMPTY') {
    findings.push({
      severity: 'warning',
      code: 'REC-09',
      detail:
        `حالة القاعدة ${dbState.state === 'EMPTY' ? 'فارغة (الجداول المرجعية صفرية)' : 'غير مهيأة (مخطط غائب)'} — ` +
        `users=${dbState.counts.users} products=${dbState.counts.products} orders=${dbState.counts.orders}` +
        (dbState.recentlyCreated ? ' (إنشاء حديث)' : ''),
    });
  } else if (dbState.state === 'CLASSIFICATION_FAILED') {
    findings.push({
      severity: 'warning',
      code: 'REC-09',
      detail: `تعذر تصنيف حالة القاعدة (${dbState.error ?? 'سبب غير معروف'}) — لا يُعد هذا تطابقاً ناجحاً`,
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    checkedOrders: orders.length,
    findings,
    totals: {
      ordersWithPaidPayments: paidByOrder.size,
      refundsLedgerTotal,
      walletLedgerRefundsTotal,
      codCollectedShipments,
      codCollectedAmount,
      stalePendingPayments: stalePending,
    },
  };
}
