import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    user: { updateMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    loyaltyTransaction: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    requireAdmin: vi.fn(),
    getAdminActorId: vi.fn(),
    findUser: vi.fn(),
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
    user: { findUnique: mocks.findUser },
    $transaction: mocks.transaction,
  },
}));

import { POST } from './route';

function post(points: unknown, type = 'earn') {
  return POST(new NextRequest('http://localhost/api/admin/users/loyalty', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: 'user-1', points, type }),
  }));
}

describe('legacy admin loyalty adjustment endpoint', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findUser.mockResolvedValue({ id: 'user-1', loyaltyPoints: 490 });
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.user.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.user.findUnique.mockResolvedValue({ id: 'user-1', loyaltyPoints: 500 });
    mocks.tx.user.update.mockResolvedValue({ id: 'user-1', loyaltyPoints: 500, loyaltyTier: 'silver' });
    mocks.tx.loyaltyTransaction.create.mockResolvedValue({ id: 'loyalty-1' });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects non-integer and non-finite point values', async () => {
    const fractional = await post(1.5);
    expect(fractional.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();

    const infinite = await POST(new NextRequest('http://localhost/api/admin/users/loyalty', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"userId":"user-1","points":1e999,"type":"earn"}',
    }));
    expect(infinite.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('uses an atomic compare-and-set and records the movement and audit', async () => {
    const response = await post(10);

    expect(response.status).toBe(200);
    expect(mocks.tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', loyaltyPoints: 490 },
      data: { loyaltyPoints: { increment: 10 } },
    });
    expect(mocks.tx.loyaltyTransaction.create).toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        action: 'LOYALTY_ADJUSTMENT',
        entity: 'User',
        entityId: 'user-1',
      }),
    }));
  });

  it('returns 409 when another adjustment changes the balance first', async () => {
    mocks.tx.user.updateMany.mockResolvedValue({ count: 0 });

    const response = await post(10);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'LOYALTY_POINTS_CONFLICT' });
    expect(mocks.tx.loyaltyTransaction.create).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('prevents redeem and expire operations from making the balance negative', async () => {
    mocks.findUser.mockResolvedValue({ id: 'user-1', loyaltyPoints: 5 });

    const response = await post(10, 'expire');

    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
