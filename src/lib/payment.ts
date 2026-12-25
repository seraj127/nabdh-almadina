/**
 * LEGACY PAYMENT MODULE — FAIL-CLOSED CONVERSION (Group 5, owner order
 * 2026-12-20 §5.1: "إزالة سلوكه غير الآمن أو تحويله إلى مسار يفشل مغلقاً،
 * مع إثبات عدم وجود مستدعين له قبل اتخاذ قرار بشأن حذفه").
 *
 * CALLER PROOF [E] (grep over the whole src tree, this round):
 *   `from '@/lib/payment'`  → 0 matches
 *   `require('.../lib/payment')` → 0 matches
 * Every payment route that used to call it is 410-closed (Phase 1 lockdown):
 *   POST /api/payment/initiate → 410, POST /api/payment/verify → 410.
 * The module is therefore DEAD CODE. Deletion is an OWNER decision; per the
 * owner's order the unsafe behavior is REMOVED NOW by converting every
 * write path to fail-closed (explicit refusal, ZERO database writes) so a
 * future re-wiring can never resurrect the old hazards:
 *
 * HAZARD 1 (removed): card payments were SIMULATED as successful when
 *   PAYMENT_GATEWAY_URL was absent — fake money.
 * HAZARD 2 (removed): wallet deductions used an unconditional decrement
 *   (no CAS) — could drive balances negative under concurrency.
 * HAZARD 3 (removed): refundPayment moved wallet money with NO Refund row,
 *   NO per-payment CAS and NO cumulative ceiling — the exact F-3 pattern.
 *
 * The ONLY legitimate payment paths in the project are:
 *   - COD (cash on delivery) — recorded on explicit collection evidence
 *     (F-9) inside the shipping/webhook + admin confirmation flows.
 *   - EzonePay — src/lib/payments/ezonepay.ts (amount/currency/reference
 *     verified, single active session, fail-closed).
 *   - Wallet refunds — the unified refund service in src/lib/refunds.ts
 *     (createRefundWithGuards / refundOrderOnCancellation /
 *     refundOrderViaStatusTransition).
 */

import { db } from '@/lib/db';

// ─── Types ─────────────────────────────────────────────────
export type PaymentMethod = 'cod' | 'card' | 'bank_transfer' | 'wallet';

export interface InitiatePaymentParams {
  orderId: string;
  userId: string;
  amount: number;
  method: PaymentMethod;
  currency?: string;
  cardLast4?: string;    // Only last 4 digits — never full card number
  cardExpiry?: string;   // MM/YY only
  cardBrand?: string;
  bankReference?: string;
  receiptUrl?: string;
}

export interface PaymentResult {
  success: boolean;
  transactionId: string;
  status: string;
  paymentUrl?: string;
  reference?: string;
  gatewayTxnId?: string;
  error?: string;
}

export const LEGACY_PAYMENT_PATH_CLOSED =
  'LEGACY_PAYMENT_PATH_CLOSED — هذا المسار القديم مغلق فشلاً مغلقاً ولا يكتب أي شيء. ' +
  'المسارات الشرعية: COD (بتأكيد تحصيل صريح)، EzonePay (lib/payments/ezonepay)، ' +
  'واستردادات المحفظة عبر الخدمة الموحدة (lib/refunds).';

// ─── Libyan Bank Info (read-only reference data — kept) ────
export const LIBYAN_BANKS = {
  nameAr: 'مصرف الجمهورية',
  nameEn: 'Republic Bank',
  accountName: 'نبض المدينة للتجارة الإلكترونية',
  accountNumber: '0123456789012',
  iban: 'LY00 0100 0000 0000 0012 3456 78',
  swiftCode: 'JUMOLYLA',
} as const;

// ─── Initiate Payment — CLOSED (fail-closed, zero writes) ───
export async function initiatePayment(params: InitiatePaymentParams): Promise<PaymentResult> {
  void params;
  return {
    success: false,
    transactionId: '',
    status: 'failed',
    error: LEGACY_PAYMENT_PATH_CLOSED,
  };
}

// ─── Verify Payment — CLOSED (fail-closed, zero writes) ───
// The old implementation trusted caller-supplied `status` and could flip a
// transaction to completed — a customer could "verify" its own payment.
export async function verifyPayment(
  transactionId: string,
  gatewayData?: { gatewayTxnId?: string; status?: string; cardLast4?: string; cardBrand?: string }
): Promise<PaymentResult> {
  void gatewayData;
  return {
    success: false,
    transactionId: transactionId ?? '',
    status: 'failed',
    error: LEGACY_PAYMENT_PATH_CLOSED,
  };
}

// ─── Refund Payment — CLOSED (fail-closed, zero writes) ───
// Refunds MUST go through the unified refund service (src/lib/refunds.ts):
// order-state check + cumulative ceiling + duplicate prevention (per-payment
// CAS) + formal Refund row + wallet ledger + roll-up + audit — all inside
// ONE transaction. This legacy shortcut did none of that.
export async function refundPayment(transactionId: string, reason: string): Promise<PaymentResult> {
  void reason;
  return {
    success: false,
    transactionId: transactionId ?? '',
    status: 'failed',
    error: LEGACY_PAYMENT_PATH_CLOSED,
  };
}

// ─── Read-only helpers (kept — harmless, no writes) ────────
export async function getPaymentByOrder(orderId: string) {
  return db.paymentTransaction.findFirst({
    where: { orderId },
    orderBy: { createdAt: 'desc' },
  });
}

export async function getUserPayments(userId: string, limit: number = 20) {
  return db.paymentTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}
