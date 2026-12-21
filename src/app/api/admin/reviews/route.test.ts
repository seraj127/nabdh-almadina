import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    review: { update: vi.fn(), findMany: vi.fn() },
    product: { update: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    requireAdmin: vi.fn(),
    getAdminActorId: vi.fn(),
    findUnique: vi.fn(),
    transaction: vi.fn(),
    tx,
  };
});

vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mocks.requireAdmin,
  getAdminActorId: mocks.getAdminActorId,
}));
vi.mock('@/lib/db', () => ({
  db: {
    review: { findUnique: mocks.findUnique },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { PATCH } from './route';

function request(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/admin/reviews', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('admin review safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findUnique.mockResolvedValue({ id: 'review-1', productId: 'product-1' });
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.review.update.mockResolvedValue({ id: 'review-1', isActive: false });
    mocks.tx.review.findMany.mockResolvedValue([{ rating: 4 }, { rating: 5 }]);
    mocks.tx.product.update.mockResolvedValue({ id: 'product-1' });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects invalid ratings before mutation', async () => {
    const response = await PATCH(request({ id: 'review-1', rating: 6 }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_REVIEW_RATING' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('updates the review, product aggregates, and audit in one transaction', async () => {
    const response = await PATCH(request({ id: 'review-1', isActive: false }));

    expect(response.status).toBe(200);
    expect(mocks.tx.review.update).toHaveBeenCalled();
    expect(mocks.tx.product.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'product-1' },
      data: { rating: 4.5, reviewCount: 2 },
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        action: 'UPDATE_REVIEW',
        entityId: 'review-1',
      }),
    }));
  });
});
