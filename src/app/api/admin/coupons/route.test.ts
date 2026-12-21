import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    coupon: { create: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    requireAdmin: vi.fn(),
    getAdminActorId: vi.fn(),
    findCoupon: vi.fn(),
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
    coupon: { findUnique: mocks.findCoupon },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { POST, PATCH, DELETE } from './route';

function request(method: string, body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/admin/coupons', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('admin coupon write safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findCoupon.mockResolvedValue(null);
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.coupon.create.mockResolvedValue({ id: 'coupon-1', code: 'SAVE10' });
    mocks.tx.coupon.update.mockResolvedValue({ id: 'coupon-1', code: 'SAVE10', isActive: false });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects invalid coupon codes and numeric values', async () => {
    const response = await POST(request('POST', { code: 'x', value: -10 }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_COUPON_CODE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('creates a normalized coupon with an audit record atomically', async () => {
    const response = await POST(request('POST', { code: 'save10', value: 10 }));

    expect(response.status).toBe(201);
    expect(mocks.tx.coupon.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ code: 'SAVE10', value: 10, usageCount: 0 }),
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        action: 'CREATE_COUPON',
        entity: 'Coupon',
        entityId: 'coupon-1',
      }),
    }));
  });

  it('does not allow clients to overwrite the system usage counter', async () => {
    mocks.findCoupon.mockResolvedValue({
      id: 'coupon-1',
      code: 'SAVE10',
      startsAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    });
    const response = await PATCH(request('PATCH', { id: 'coupon-1', usageCount: 999 }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'EMPTY_COUPON_UPDATE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('deactivates coupons instead of deleting historical records', async () => {
    mocks.findCoupon.mockResolvedValue({ id: 'coupon-1', code: 'SAVE10' });
    const response = await DELETE(request('DELETE', { id: 'coupon-1' }));

    expect(response.status).toBe(200);
    expect(mocks.tx.coupon.update).toHaveBeenCalledWith({
      where: { id: 'coupon-1' },
      data: { isActive: false },
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalled();
  });
});
