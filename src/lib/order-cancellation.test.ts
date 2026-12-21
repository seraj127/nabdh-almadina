import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), transaction: vi.fn() }));
vi.mock('@/lib/db', () => ({
  db: { order: { findUnique: mocks.findUnique }, $transaction: mocks.transaction },
}));

import { cancelCustomerOrder } from './order-cancellation';

describe('customer order cancellation carrier gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects cancellation after an order has been accepted by the carrier', async () => {
    mocks.findUnique.mockResolvedValue({ id: 'order-1', userId: 'user-1', status: 'confirmed', items: [] });

    await expect(cancelCustomerOrder({ orderId: 'order-1', userId: 'user-1' }))
      .rejects.toMatchObject({ code: 'ORDER_NOT_CANCELLABLE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
