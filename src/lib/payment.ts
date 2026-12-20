/**
 * Payment Gateway Service for نبض المدينة (Nabd Al-Madina)
 * Supports: Card, Bank Transfer, Wallet, COD
 * Graceful fallback when gateway is not configured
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
  cardExpiry?: string;  // MM/YY only
  cardBrand?: string;
  bankReference?: string;
  receiptUrl?: string;
}

export interface PaymentResult {
  success: boolean;
  transactionId: string;
  status: string;
  paymentUrl?: string;       // For card 3D Secure redirect
  reference?: string;        // For bank transfer reference
  gatewayTxnId?: string;
  error?: string;
}

// ─── Libyan Bank Info ──────────────────────────────────────
export const LIBYAN_BANKS = {
  nameAr: 'مصرف الجمهورية',
  nameEn: 'Republic Bank',
  accountName: 'نبض المدينة للتجارة الإلكترونية',
  accountNumber: '0123456789012',
  iban: 'LY00 0100 0000 0000 0012 3456 78',
  swiftCode: 'JUMOLYLA',
} as const;

// ─── Generate Reference Number ─────────────────────────────
function generatePaymentReference(): string {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `PAY-${timestamp}-${random}`;
}

// ─── Initiate Payment ──────────────────────────────────────
export async function initiatePayment(params: InitiatePaymentParams): Promise<PaymentResult> {
  const { orderId, userId, amount, method, currency = 'LYD' } = params;

  if (!Number.isFinite(amount) || amount <= 0) {
    return { success: false, transactionId: '', status: 'failed', error: 'Invalid payment amount' };
  }
  if (currency !== 'LYD') {
    return { success: false, transactionId: '', status: 'failed', error: 'Unsupported payment currency' };
  }
  if (!orderId || !userId) {
    return { success: false, transactionId: '', status: 'failed', error: 'Order and user are required' };
  }

  // Validate user
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) {
    return { success: false, transactionId: '', status: 'failed', error: 'User not found' };
  }

  // Bind every payment initiation to the authenticated customer's actual
  // order and exact server-calculated total. Never accept a client-chosen
  // amount or a payment method different from the order's saved method.
  const order = await db.order.findFirst({
    where: { id: orderId, userId },
    select: { total: true, paymentMethod: true, paymentStatus: true },
  });
  if (!order) {
    return { success: false, transactionId: '', status: 'failed', error: 'Order not found for this user' };
  }
  if (Number(order.total) !== amount) {
    return { success: false, transactionId: '', status: 'failed', error: 'Payment amount does not match order total' };
  }
  if (order.paymentMethod !== method) {
    return { success: false, transactionId: '', status: 'failed', error: 'Payment method does not match the order' };
  }
  if (order.paymentStatus === 'paid' || order.paymentStatus === 'refunded') {
    return { success: false, transactionId: '', status: 'failed', error: 'Order is not payable' };
  }

  // Method-specific processing
  switch (method) {
    case 'cod': {
      // Cash on delivery - no payment needed upfront
      const txn = await db.paymentTransaction.create({
        data: {
          orderId,
          userId,
          amount,
          currency,
          method: 'cod',
          status: 'pending',
          gatewayName: 'cod',
        },
      });
      return { success: true, transactionId: txn.id, status: 'pending' };
    }

    case 'wallet': {
      return await processWalletPayment(userId, amount, orderId);
    }

    case 'card': {
      return await processCardPayment(params);
    }

    case 'bank_transfer': {
      return await processBankTransfer(params);
    }

    default:
      return { success: false, transactionId: '', status: 'failed', error: `Unknown payment method: ${method}` };
  }
}

// ─── Wallet Payment ────────────────────────────────────────
async function processWalletPayment(
  userId: string,
  amount: number,
  orderId: string
): Promise<PaymentResult> {
  if (!Number.isFinite(amount) || amount <= 0) {
    return { success: false, transactionId: '', status: 'failed', error: 'Invalid wallet payment amount' };
  }

  try {
    const txn = await db.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, userId },
        select: { id: true, total: true, paymentStatus: true },
      });
      if (!order) throw new Error('WALLET_PAYMENT_ORDER_NOT_FOUND');
      if (Number(order.total) !== amount) throw new Error('WALLET_PAYMENT_AMOUNT_MISMATCH');
      if (order.paymentStatus === 'paid' || order.paymentStatus === 'refunded') {
        throw new Error('WALLET_PAYMENT_ORDER_NOT_PAYABLE');
      }

      // The conditional debit is the balance claim. It cannot overdraw the
      // wallet, even when two checkouts race against the same balance.
      const debit = await tx.user.updateMany({
        where: { id: userId, walletBalance: { gte: amount } },
        data: { walletBalance: { decrement: amount } },
      });
      if (debit.count !== 1) throw new Error('INSUFFICIENT_WALLET_BALANCE');

      const payment = await tx.paymentTransaction.create({
        data: {
          orderId,
          userId,
          amount,
          currency: 'LYD',
          method: 'wallet',
          status: 'processing',
          gatewayName: 'wallet',
        },
      });

      const orderClaim = await tx.order.updateMany({
        where: { id: orderId, userId, paymentStatus: order.paymentStatus },
        data: { paymentStatus: 'paid' },
      });
      if (orderClaim.count !== 1) throw new Error('WALLET_PAYMENT_ORDER_STATE_CONFLICT');

      await tx.walletTransaction.create({
        data: {
          userId,
          type: 'withdrawal',
          amount,
          currency: 'LYD',
          reference: orderId,
          description: `دفعة من المحفظة للطلب #${orderId}`,
          status: 'completed',
        },
      });

      await tx.paymentTransaction.update({
        where: { id: payment.id, status: 'processing' },
        data: { status: 'completed', paidAt: new Date() },
      });

      return payment;
    });

    return {
      success: true,
      transactionId: txn.id,
      status: 'completed',
      gatewayTxnId: txn.id,
    };
  } catch (error) {
    return {
      success: false,
      transactionId: '',
      status: 'failed',
      error: error instanceof Error ? error.message : 'Wallet payment failed',
    };
  }
}

// ─── Card Payment ──────────────────────────────────────────
async function processCardPayment(params: InitiatePaymentParams): Promise<PaymentResult> {
  const { orderId, userId, amount, cardLast4: cardLast4Param, cardBrand } = params;
  const cardLast4 = cardLast4Param || null;
  const gatewayUrl = process.env.PAYMENT_GATEWAY_URL;
  const gatewayKey = process.env.PAYMENT_GATEWAY_KEY;

  // Never simulate a successful card payment. Missing gateway credentials
  // must fail before creating a payable transaction.
  if (!gatewayUrl || !gatewayKey) {
    return {
      success: false,
      transactionId: '',
      status: 'failed',
      error: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
    };
  }

  const txn = await db.paymentTransaction.create({
    data: {
      orderId,
      userId,
      amount,
      currency: 'LYD',
      method: 'card',
      status: 'pending',
      gatewayName: process.env.PAYMENT_GATEWAY || 'sadad',
      cardLast4,
      cardBrand: cardBrand || null,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    },
  });

  try {
    const response = await fetch(gatewayUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${gatewayKey}`,
      },
      body: JSON.stringify({
        amount,
        currency: 'LYD',
        reference: txn.id,
        returnUrl: `${process.env.NEXT_PUBLIC_BASE_URL || 'https://nabd-almadina.ly'}/api/payment/verify`,
        metadata: { orderId, userId },
      }),
    });

    if (!response.ok) {
      await db.paymentTransaction.updateMany({
        where: { id: txn.id, status: 'pending' },
        data: { status: 'failed' },
      });
      return { success: false, transactionId: txn.id, status: 'failed', error: 'Payment gateway error' };
    }

    const data = await response.json();
    const gatewayTxnId = data.transactionId || data.id;
    const paymentUrl = data.paymentUrl || data.redirectUrl;
    if (typeof gatewayTxnId !== 'string' || !gatewayTxnId || typeof paymentUrl !== 'string' || !paymentUrl) {
      await db.paymentTransaction.updateMany({
        where: { id: txn.id, status: 'pending' },
        data: { status: 'failed' },
      });
      return { success: false, transactionId: txn.id, status: 'failed', error: 'Invalid payment gateway response' };
    }

    await db.paymentTransaction.update({
      where: { id: txn.id, status: 'pending' },
      data: { status: 'processing', gatewayTxnId },
    });

    return {
      success: true,
      transactionId: txn.id,
      status: 'processing',
      paymentUrl,
      gatewayTxnId,
    };
  } catch (error) {
    await db.paymentTransaction.updateMany({
      where: { id: txn.id, status: 'pending' },
      data: { status: 'failed' },
    });
    return { success: false, transactionId: txn.id, status: 'failed', error: String(error) };
  }
}

// ─── Bank Transfer ─────────────────────────────────────────
async function processBankTransfer(params: InitiatePaymentParams): Promise<PaymentResult> {
  const { orderId, userId, amount, bankReference, receiptUrl } = params;
  const reference = generatePaymentReference();

  const txn = await db.paymentTransaction.create({
    data: {
      orderId,
      userId,
      amount,
      currency: 'LYD',
      method: 'bank_transfer',
      status: 'pending',
      gatewayName: 'bank_transfer',
      bankReference: bankReference || reference,
      receiptUrl: receiptUrl || null,
    },
  });

  return {
    success: true,
    transactionId: txn.id,
    status: 'pending',
    reference,
  };
}

// ─── Verify Payment ────────────────────────────────────────
export async function verifyPayment(
  transactionId: string,
  gatewayData?: { gatewayTxnId?: string; status?: string; cardLast4?: string; cardBrand?: string }
): Promise<PaymentResult> {
  const txn = await db.paymentTransaction.findUnique({ where: { id: transactionId } });
  if (!txn) {
    return { success: false, transactionId: '', status: 'failed', error: 'Transaction not found' };
  }

  if (txn.status === 'completed') {
    return { success: true, transactionId: txn.id, status: 'completed' };
  }

  // Update from gateway data
  const updateData: Record<string, string | boolean | Date | null> = {};
  if (gatewayData?.gatewayTxnId) updateData.gatewayTxnId = gatewayData.gatewayTxnId;
  if (gatewayData?.cardLast4) updateData.cardLast4 = gatewayData.cardLast4;
  if (gatewayData?.cardBrand) updateData.cardBrand = gatewayData.cardBrand;

  const isSuccessful = gatewayData?.status === 'completed' || gatewayData?.status === 'paid';

  updateData.status = isSuccessful ? 'completed' : 'failed';
  if (isSuccessful) updateData.paidAt = new Date();

  await db.paymentTransaction.update({
    where: { id: transactionId },
    data: updateData,
  });

  // If payment completed, update order payment status
  if (isSuccessful && txn.orderId) {
    await db.order.update({
      where: { id: txn.orderId },
      data: { paymentStatus: 'paid' },
    }).catch(() => {});
  }

  return {
    success: isSuccessful,
    transactionId: txn.id,
    status: updateData.status,
  };
}

// ─── Refund Payment ────────────────────────────────────────
export async function refundPayment(
  transactionId: string,
  reason: string
): Promise<PaymentResult> {
  const txn = await db.paymentTransaction.findUnique({ where: { id: transactionId } });
  if (!txn) {
    return { success: false, transactionId: '', status: 'failed', error: 'Transaction not found' };
  }

  if (txn.status !== 'completed') {
    return { success: false, transactionId: txn.id, status: txn.status, error: 'Cannot refund non-completed transaction' };
  }

  // Only wallet refunds can be completed locally. Card and bank-transfer
  // refunds require a verified provider operation; never mark them refunded
  // or claim funds were returned without that provider confirmation.
  if (txn.method !== 'wallet') {
    return {
      success: false,
      transactionId: txn.id,
      status: txn.status,
      error: 'GATEWAY_REFUND_UNSUPPORTED: provider refund integration is required',
    };
  }

  const amount = Number(txn.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { success: false, transactionId: txn.id, status: txn.status, error: 'Invalid refund amount' };
  }

  try {
    await db.$transaction(async (tx) => {
      // Claim the completed payment exactly once. A concurrent refund loses
      // this compare-and-set and cannot credit the wallet a second time.
      const claim = await tx.paymentTransaction.updateMany({
        where: { id: transactionId, status: 'completed', method: 'wallet' },
        data: {
          status: 'refunded',
          refundReason: reason.trim().slice(0, 1000),
          refundedAt: new Date(),
        },
      });

      if (claim.count !== 1) {
        throw new Error('REFUND_ALREADY_PROCESSED');
      }

      if (txn.orderId) {
        const orderUpdate = await tx.order.updateMany({
          where: { id: txn.orderId, paymentStatus: { not: 'refunded' } },
          data: { paymentStatus: 'refunded' },
        });
        if (orderUpdate.count !== 1) {
          throw new Error('REFUND_ORDER_STATE_CONFLICT');
        }
      }

      await tx.user.update({
        where: { id: txn.userId },
        data: { walletBalance: { increment: amount } },
      });

      await tx.walletTransaction.create({
        data: {
          userId: txn.userId,
          type: 'refund',
          amount,
          currency: txn.currency,
          reference: txn.orderId || txn.id,
          description: `استرداد مبلغ من المحفظة - ${reason.trim().slice(0, 1000)}`,
          status: 'completed',
        },
      });
    });

    return { success: true, transactionId, status: 'refunded' };
  } catch (error) {
    return {
      success: false,
      transactionId: txn.id,
      status: 'completed',
      error: error instanceof Error ? error.message : 'Refund failed',
    };
  }
}

// ─── Get Payment by Order ──────────────────────────────────
export async function getPaymentByOrder(orderId: string) {
  return db.paymentTransaction.findFirst({
    where: { orderId },
    orderBy: { createdAt: 'desc' },
  });
}

// ─── Get User Payments ─────────────────────────────────────
export async function getUserPayments(userId: string, limit: number = 20) {
  return db.paymentTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}
