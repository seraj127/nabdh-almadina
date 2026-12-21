import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    user: { update: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    requireAdmin: vi.fn(),
    getAdminActorId: vi.fn(),
    transaction: vi.fn(),
    tx,
  };
});

vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mocks.requireAdmin,
  getAdminActorId: mocks.getAdminActorId,
}));
vi.mock('@/lib/db', () => ({
  db: { $transaction: mocks.transaction },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { PATCH } from './route';

function patch(body: Record<string, unknown>) {
  return PATCH(new NextRequest('http://localhost/api/admin/users', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

describe('admin user updates', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.user.update.mockResolvedValue({
      id: 'user-1',
      role: 'customer',
      loyaltyTier: 'bronze',
      isActive: true,
    });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects unsupported roles before writing', async () => {
    const response = await patch({ id: 'user-1', role: 'superadmin' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_USER_ROLE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects direct wallet balance changes', async () => {
    const response = await patch({ id: 'user-1', walletBalance: 500 });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'WALLET_BALANCE_DERIVED' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('updates the user and records the actor audit in one transaction', async () => {
    const response = await patch({ id: 'user-1', role: 'vendor', isActive: false });

    expect(response.status).toBe(200);
    expect(mocks.tx.user.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'user-1' },
      data: { role: 'vendor', isActive: false },
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        action: 'UPDATE_USER',
        entity: 'User',
        entityId: 'user-1',
      }),
    }));
  });

  it('rejects malformed email addresses', async () => {
    const response = await patch({ id: 'user-1', email: 'not-an-email' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_EMAIL' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('accepts a valid email address', async () => {
    const response = await patch({ id: 'user-1', email: 'customer@example.com' });

    expect(response.status).toBe(200);
    expect(mocks.tx.user.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { email: 'customer@example.com' },
    }));
  });

  it('rejects empty updates', async () => {
    const response = await patch({ id: 'user-1' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'EMPTY_USER_UPDATE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
