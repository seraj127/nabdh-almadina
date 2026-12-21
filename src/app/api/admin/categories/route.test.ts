import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    category: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    product: { updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    requireAdmin: vi.fn(),
    getAdminActorId: vi.fn(),
    categoryFindUnique: vi.fn(),
    categoryFindFirst: vi.fn(),
    categoryCount: vi.fn(),
    productCount: vi.fn(),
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
    category: {
      findUnique: mocks.categoryFindUnique,
      findFirst: mocks.categoryFindFirst,
      count: mocks.categoryCount,
    },
    product: { count: mocks.productCount },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { PATCH, DELETE } from './route';

function request(method: string, body?: Record<string, unknown>, url = 'http://localhost/api/admin/categories') {
  return new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

describe('admin category write safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.categoryFindUnique.mockResolvedValue({ id: 'category-1', slug: 'home' });
    mocks.categoryFindFirst.mockResolvedValue(null);
    mocks.categoryCount.mockResolvedValue(0);
    mocks.productCount.mockResolvedValue(0);
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.category.update.mockResolvedValue({ id: 'category-1', isActive: false });
    mocks.tx.category.updateMany.mockResolvedValue({ count: 0 });
    mocks.tx.product.updateMany.mockResolvedValue({ count: 0 });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects empty category updates', async () => {
    const response = await PATCH(request('PATCH', { id: 'category-1', ignored: true }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'EMPTY_CATEGORY_UPDATE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('updates only allowlisted fields and audits atomically', async () => {
    const response = await PATCH(request('PATCH', {
      id: 'category-1',
      nameAr: 'المنزل',
      unexpectedAdminFlag: true,
    }));

    expect(response.status).toBe(200);
    expect(mocks.tx.category.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'category-1' },
      data: { nameAr: 'المنزل' },
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        action: 'UPDATE_CATEGORY',
        entityId: 'category-1',
      }),
    }));
  });

  it('deactivates categories and preserves associated records', async () => {
    const response = await DELETE(request('DELETE', undefined, 'http://localhost/api/admin/categories?id=category-1'));

    expect(response.status).toBe(200);
    expect(mocks.tx.category.update).toHaveBeenCalledWith({
      where: { id: 'category-1' },
      data: { isActive: false },
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalled();
  });
});
