import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    user: {
      updateMany: vi.fn(),
      update: vi.fn(),
      findUnique: vi.fn(),
    },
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
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { PATCH } from './route';

function patchProfile(profile: Record<string, unknown>) {
  return PATCH(
    new NextRequest('http://localhost/api/admin/users/user-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile),
    }),
    { params: Promise.resolve({ id: 'user-1' }) },
  );
}

function patch(loyaltyAdjustment: Record<string, unknown>) {
  return PATCH(
    new NextRequest('http://localhost/api/admin/users/user-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loyaltyAdjustment }),
    }),
    { params: Promise.resolve({ id: 'user-1' }) },
  );
}

describe('admin loyalty point adjustments', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findUser.mockResolvedValue({ id: 'user-1', loyaltyPoints: 50 });
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.user.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.user.update.mockResolvedValue({ id: 'user-1', email: 'user@example.com' });
    mocks.tx.user.findUnique.mockResolvedValue({ id: 'user-1', loyaltyPoints: 45 });
    mocks.tx.loyaltyTransaction.create.mockResolvedValue({ id: 'loyalty-1' });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects fractional points before starting a transaction', async () => {
    const response = await patch({ type: 'redeem', points: 1.5 });

    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects non-finite points before starting a transaction', async () => {
    const response = await PATCH(
      new NextRequest('http://localhost/api/admin/users/user-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: '{"loyaltyAdjustment":{"type":"earn","points":1e999}}',
      }),
      { params: Promise.resolve({ id: 'user-1' }) },
    );

    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('uses a conditional balance update and records the movement and audit atomically', async () => {
    const response = await patch({ type: 'redeem', points: 5 });

    expect(response.status).toBe(200);
    expect(mocks.tx.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'user-1',
        loyaltyPoints: { equals: 50, gte: 5 },
      },
      data: { loyaltyPoints: { decrement: 5 } },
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

  it('returns a conflict when another adjustment changes the balance first', async () => {
    mocks.tx.user.updateMany.mockResolvedValue({ count: 0 });

    const response = await patch({ type: 'redeem', points: 5 });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'LOYALTY_POINTS_CONFLICT' });
    expect(mocks.tx.loyaltyTransaction.create).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });
  it('rejects malformed profile email before starting a transaction', async () => {
    const response = await patchProfile({ email: 'not-an-email' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_USER_EMAIL' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects non-string profile names before starting a transaction', async () => {
    const response = await patchProfile({ name: 123 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_USER_NAME' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('normalizes profile email and audits only changed field names', async () => {
    const response = await patchProfile({ email: ' USER@EXAMPLE.COM ' });
    expect(response.status).toBe(200);
    expect(mocks.tx.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { email: 'user@example.com' },
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ details: JSON.stringify({ changes: ['email'] }) }),
    }));
  });

  it('rejects mixed profile and balance operations', async () => {
    const response = await patchProfile({ email: 'user@example.com', loyaltyAdjustment: { type: 'earn', points: 1 } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'AMBIGUOUS_USER_UPDATE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

});
