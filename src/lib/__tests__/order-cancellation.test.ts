import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDb, mockTx } = vi.hoisted(() => {
  const tx = {
    order: { updateMany: vi.fn() },
    orderStatusLog: { create: vi.fn() },
    product: { updateMany: vi.fn() },
    inventoryMovement: { create: vi.fn() },
    coupon: { updateMany: vi.fn() },
    loyaltyTransaction: { findFirst: vi.fn(), create: vi.fn() },
    user: { updateMany: vi.fn() },
  };

  return {
    mockTx: tx,
    mockDb: {
      order: { findUnique: vi.fn() },
      notification: { create: vi.fn() },
      $transaction: vi.fn(),
    },
  };
});

vi.mock('@/lib/db', () => ({ db: mockDb }));

import {
  cancelCustomerOrder,
  CustomerCancellationError,
} from '@/lib/order-cancellation';

const orderFixture = {
  id: 'order-1',
  userId: 'user-1',
  orderNumber: 'NM-20261221-0001',
  status: 'pending',
  couponId: null,
  items: [{ productId: 'product-1', quantity: 2 }],
};

describe('cancelCustomerOrder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.order.findUnique.mockResolvedValue(orderFixture);
    mockDb.$transaction.mockImplementation((callback: (tx: typeof mockTx) => unknown) =>
      callback(mockTx)
    );
    mockTx.order.updateMany.mockResolvedValue({ count: 1 });
    mockTx.product.updateMany.mockResolvedValue({ count: 1 });
    mockTx.loyaltyTransaction.findFirst.mockResolvedValue({ points: 5 });
    mockTx.user.updateMany.mockResolvedValue({ count: 1 });
    mockTx.orderStatusLog.create.mockResolvedValue({});
    mockTx.inventoryMovement.create.mockResolvedValue({});
    mockTx.loyaltyTransaction.create.mockResolvedValue({});
    mockDb.notification.create.mockResolvedValue({});
  });

  it('commits cancellation side effects only after winning the conditional state transition', async () => {
    const result = await cancelCustomerOrder({
      orderId: 'order-1',
      userId: 'user-1',
      reason: 'Customer request',
    });

    expect(result.status).toBe('cancelled');
    expect(result.refundedPoints).toBe(5);
    expect(mockTx.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'order-1',
          userId: 'user-1',
          status: { in: ['pending'] },
        }),
      })
    );
    expect(mockTx.product.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'product-1', reservedStock: { gte: 2 } },
        data: { reservedStock: { decrement: 2 } },
      })
    );
    expect(mockTx.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1', loyaltyPoints: { gte: 5 } },
      })
    );
    expect(mockTx.inventoryMovement.create).toHaveBeenCalledTimes(1);
    expect(mockTx.loyaltyTransaction.create).toHaveBeenCalledTimes(1);
  });

  it('rejects customer cancellation after carrier acceptance', async () => {
    mockDb.order.findUnique.mockResolvedValue({ ...orderFixture, status: 'confirmed' });

    await expect(
      cancelCustomerOrder({ orderId: 'order-1', userId: 'user-1' })
    ).rejects.toMatchObject({
      code: 'ORDER_NOT_CANCELLABLE',
    });

    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a duplicate or racing cancellation before releasing stock', async () => {
    mockTx.order.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      cancelCustomerOrder({ orderId: 'order-1', userId: 'user-1' })
    ).rejects.toMatchObject({
      code: 'ORDER_NOT_CANCELLABLE',
    });

    expect(mockTx.product.updateMany).not.toHaveBeenCalled();
    expect(mockTx.inventoryMovement.create).not.toHaveBeenCalled();
    expect(mockTx.loyaltyTransaction.create).not.toHaveBeenCalled();
  });

  it('aborts when the reserved stock cannot cover the release quantity', async () => {
    mockTx.product.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      cancelCustomerOrder({ orderId: 'order-1', userId: 'user-1' })
    ).rejects.toBeInstanceOf(CustomerCancellationError);

    expect(mockTx.inventoryMovement.create).not.toHaveBeenCalled();
    expect(mockTx.loyaltyTransaction.create).not.toHaveBeenCalled();
  });

  it('aborts when the earned loyalty points cannot be reversed safely', async () => {
    mockTx.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      cancelCustomerOrder({ orderId: 'order-1', userId: 'user-1' })
    ).rejects.toMatchObject({
      code: 'ORDER_LOYALTY_BALANCE_INCONSISTENT',
    });
    expect(mockTx.loyaltyTransaction.create).not.toHaveBeenCalled();
  });
});
