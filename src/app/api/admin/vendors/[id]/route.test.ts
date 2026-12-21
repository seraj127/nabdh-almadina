import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  getAdminActorId: vi.fn(),
  findUnique: vi.fn(),
  transaction: vi.fn(),
  update: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mocks.requireAdmin,
  getAdminActorId: mocks.getAdminActorId,
}));
vi.mock('@/lib/db', () => ({
  db: {
    vendor: { findUnique: mocks.findUnique },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({ serializeDecimal: (value: unknown) => value }));

import { PATCH } from './route';

function patch(body: unknown) {
  return PATCH(
    new NextRequest('http://localhost/api/admin/vendors/vendor-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'vendor-1' }) },
  );
}

describe('admin vendor update validation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findUnique.mockResolvedValue({ id: 'vendor-1', isVerified: false });
    mocks.update.mockResolvedValue({ id: 'vendor-1', nameAr: 'متجر' });
    mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });
    mocks.transaction.mockImplementation(async (callback: (tx: { vendor: { update: typeof mocks.update }; auditLog: { create: typeof mocks.auditCreate } }) => Promise<unknown>) =>
      callback({ vendor: { update: mocks.update }, auditLog: { create: mocks.auditCreate } }),
    );
  });

  it.each([
    { isActive: 'false' },
    { isVerified: 1 },
    { commission: '15' },
    { commission: 101 },
    { commission: -1 },
    { nameAr: 42 },
    { nameEn: '   ' },
    { email: 'not-an-email' },
    { phone: 123 },
    { bankInfo: {} },
    { type: 'UNKNOWN' },
  ])('rejects invalid vendor update %#', async (body) => {
    const response = await patch(body);
    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects an empty update', async () => {
    const response = await patch({});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'EMPTY_UPDATE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('preserves strict boolean values and writes update plus audit atomically', async () => {
    const response = await patch({ isActive: false, commission: 12.5, email: 'VENDOR@example.com' });

    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: 'vendor-1' },
      data: { isActive: false, email: 'vendor@example.com', commission: 12.5 },
    });
    expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'admin-1', entity: 'Vendor', entityId: 'vendor-1' }),
    }));
  });
});
