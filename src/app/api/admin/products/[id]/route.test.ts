import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    product: { update: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    requireAdmin: vi.fn(),
    getAdminActorId: vi.fn(),
    findProduct: vi.fn(),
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
    product: { findUnique: mocks.findProduct },
    $transaction: mocks.transaction,
  },
}));

import { PUT } from './route';

function put(body: Record<string, unknown>) {
  return PUT(new NextRequest('http://localhost/api/admin/products/product-1', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: 'product-1' }) });
}

describe('admin product update safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findProduct.mockResolvedValue({
      id: 'product-1',
      sku: 'SKU-1',
      categoryId: 'category-1',
      nameEn: 'Product',
    });
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.product.update.mockResolvedValue({ id: 'product-1', nameEn: 'Updated' });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects direct stock writes so inventory safeguards cannot be bypassed', async () => {
    const response = await put({ stock: 999 });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVENTORY_ADJUSTMENT_REQUIRED' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects non-finite product prices', async () => {
    const response = await PUT(new NextRequest('http://localhost/api/admin/products/product-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{"price":1e999}',
    }), { params: Promise.resolve({ id: 'product-1' }) });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_PRODUCT_PRICE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('updates catalog data and writes an audit event atomically', async () => {
    const response = await put({ nameEn: 'Updated' });

    expect(response.status).toBe(200);
    expect(mocks.tx.product.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'product-1' },
      data: { nameEn: 'Updated' },
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        action: 'UPDATE_PRODUCT',
        entity: 'Product',
        entityId: 'product-1',
      }),
    }));
  });
});
