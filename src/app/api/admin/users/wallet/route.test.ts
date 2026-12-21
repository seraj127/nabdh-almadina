import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    user: { updateMany: vi.fn(), findUnique: vi.fn() },
    walletTransaction: { create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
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
    walletTransaction: { findUnique: mocks.tx.walletTransaction.findUnique },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { POST } from './route';

const request = (body: unknown) => new NextRequest('http://localhost/api/admin/users/wallet', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('admin wallet input safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findUser.mockResolvedValue({ id: 'user-1', walletBalance: 100 });
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.user.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.user.findUnique.mockResolvedValue({ id: 'user-1', walletBalance: 110 });
    mocks.tx.walletTransaction.create.mockResolvedValue({ id: 'wallet-tx-1' });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects null, array, and primitive request bodies', async () => {
    for (const body of [null, [], 'deposit']) {
      const response = await POST(request(body));
      expect(response.status).toBe(400);
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it('rejects an invalid user ID and non-string description', async () => {
    const badUser = await POST(request({ userId: 12, amount: 10, type: 'deposit' }));
    const badDescription = await POST(request({ userId: 'user-1', amount: 10, type: 'deposit', description: 123 }));
    expect(badUser.status).toBe(400);
    expect(badDescription.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects mixed deposit-review and manual-adjustment fields', async () => {
    const response = await POST(request({
      transactionId: 'pending-1',
      action: 'approve',
      userId: 'user-1',
    }));
    expect(response.status).toBe(400);
    expect(mocks.tx.walletTransaction.findUnique).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects unsupported amount precision/range before database reads', async () => {
    const response = await POST(request({
      userId: 'user-1',
      amount: Number.MAX_SAFE_INTEGER + 1,
      type: 'deposit',
    }));
    expect(response.status).toBe(400);
    expect(mocks.findUser).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('keeps balance CAS, transaction record, and audit in one transaction', async () => {
    const response = await POST(request({
      userId: 'user-1',
      amount: 10,
      type: 'deposit',
      description: '  manual deposit  ',
    }));
    expect(response.status).toBe(200);
    expect(mocks.tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', walletBalance: 100 },
      data: { walletBalance: { increment: 10 } },
    });
    expect(mocks.tx.walletTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        type: 'deposit',
        amount: 10,
        description: 'manual deposit',
        status: 'completed',
      }),
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalled();
  });
});
