import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDb, mockTx } = vi.hoisted(() => {
  const tx = {
    paymentTransaction: { updateMany: vi.fn() },
    order: { updateMany: vi.fn() },
    user: { update: vi.fn() },
    walletTransaction: { create: vi.fn() },
  };
  return {
    mockTx: tx,
    mockDb: {
      paymentTransaction: { findUnique: vi.fn() },
      $transaction: vi.fn(),
    },
  };
});

vi.mock('@/lib/db', () => ({ db: mockDb }));

import { refundPayment } from '@/lib/payment';

const walletPayment = {
  id: 'payment-1',
  userId: 'user-1',
  orderId: 'order-1',
  amount: 45,
  currency: 'LYD',
  method: 'wallet',
  status: 'completed',
};

describe('refundPayment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.paymentTransaction.findUnique.mockResolvedValue(walletPayment);
    mockDb.$transaction.mockImplementation((callback: (tx: typeof mockTx) => unknown) =>
      callback(mockTx)
    );
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 1 });
    mockTx.order.updateMany.mockResolvedValue({ count: 1 });
    mockTx.user.update.mockResolvedValue({});
    mockTx.walletTransaction.create.mockResolvedValue({});
  });

  it('credits a wallet refund exactly once in the same transaction as payment/order state', async () => {
    const result = await refundPayment('payment-1', 'Customer return');

    expect(result).toMatchObject({
      success: true,
      transactionId: 'payment-1',
      status: 'refunded',
    });
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'payment-1', status: 'completed', method: 'wallet' },
      })
    );
    expect(mockTx.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'order-1',
          paymentStatus: { not: 'refunded' },
          status: { not: 'refunded' },
        },
        data: expect.objectContaining({
          status: 'refunded',
          paymentStatus: 'refunded',
          refundAmount: 45,
          refundReason: 'Customer return',
        }),
      })
    );
    expect(mockTx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: { walletBalance: { increment: 45 } },
      })
    );
    expect(mockTx.walletTransaction.create).toHaveBeenCalledTimes(1);
  });

  it('does not credit the wallet when another refund already claimed the payment', async () => {
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 0 });

    const result = await refundPayment('payment-1', 'Duplicate request');

    expect(result.success).toBe(false);
    expect(mockTx.user.update).not.toHaveBeenCalled();
    expect(mockTx.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('does not credit the wallet when the linked order cannot be updated', async () => {
    mockTx.order.updateMany.mockResolvedValue({ count: 0 });

    const result = await refundPayment('payment-1', 'Order state conflict');

    expect(result.success).toBe(false);
    expect(result.error).toBe('REFUND_ORDER_STATE_CONFLICT');
    expect(mockTx.user.update).not.toHaveBeenCalled();
    expect(mockTx.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('fails closed for card and bank-transfer refunds without provider confirmation', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue({
      ...walletPayment,
      method: 'card',
    });

    const result = await refundPayment('payment-1', 'Card refund');

    expect(result.success).toBe(false);
    expect(result.error).toContain('GATEWAY_REFUND_UNSUPPORTED');
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });
});
