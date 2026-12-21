import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = { featureFlag: { upsert: vi.fn() }, auditLog: { create: vi.fn() } };
  return { requireAdmin: vi.fn(), getAdminActorId: vi.fn(), findMany: vi.fn(), transaction: vi.fn(), tx };
});

vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mocks.requireAdmin,
  getAdminActorId: mocks.getAdminActorId,
}));
vi.mock('@/lib/db', () => ({
  db: { featureFlag: { findMany: mocks.findMany }, $transaction: mocks.transaction },
}));

import { GET, PATCH } from './route';

function request(method: string, body?: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/admin/feature-flags', {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

describe('admin feature flag safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findMany.mockResolvedValue([]);
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.featureFlag.upsert.mockResolvedValue({
      id: 'flag-1', key: 'checkout.enabled', value: false, description: null, updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects malformed keys and non-boolean values', async () => {
    const response = await PATCH(request('PATCH', { key: 'bad key', value: 'false' }));
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('updates the flag and audit record atomically', async () => {
    const response = await PATCH(request('PATCH', { key: 'checkout.enabled', value: false }));
    expect(response.status).toBe(200);
    expect(mocks.tx.featureFlag.upsert).toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1', action: 'UPDATE_FEATURE_FLAG', entityId: 'flag-1',
      }),
    }));
  });
});
