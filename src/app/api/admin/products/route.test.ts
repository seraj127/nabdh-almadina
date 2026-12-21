import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    product: { create: vi.fn(), update: vi.fn() },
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
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { POST, PATCH, DELETE } from './route';

function request(method: string, body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/admin/products', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('admin product collection write safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findProduct.mockResolvedValue(null);
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.product.create.mockResolvedValue({ id: 'product-1', stock: 0, reservedStock: 0 });
    mocks.tx.product.update.mockResolvedValue({ id: 'product-1', isActive: false });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects non-zero initial stock before creating a product', async () => {
    const response = await POST(request('POST', {
      categoryId: 'category-1',
      nameAr: 'منتج',
      nameEn: 'Product',
      price: 10,
      stock: 5,
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVENTORY_RECEIPT_REQUIRED' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('creates products with zero stock and an audit record in one transaction', async () => {
    const response = await POST(request('POST', {
      categoryId: 'category-1',
      nameAr: 'منتج',
      nameEn: 'Product',
      sku: 'SKU-1',
      price: 10,
    }));

    expect(response.status).toBe(201);
    expect(mocks.tx.product.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ stock: 0, reservedStock: 0 }),
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        action: 'CREATE_PRODUCT',
        entity: 'Product',
        entityId: 'product-1',
      }),
    }));
  });

  it('rejects stock and reserved-stock updates through the product endpoint', async () => {
    mocks.findProduct.mockResolvedValue({ id: 'product-1', nameEn: 'Product' });
    const response = await PATCH(request('PATCH', { id: 'product-1', stock: 100 }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVENTORY_ADJUSTMENT_REQUIRED' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('deactivates rather than hard-deleting products and records the action', async () => {
    mocks.findProduct.mockResolvedValue({ id: 'product-1', nameEn: 'Product' });
    const response = await DELETE(request('DELETE', { id: 'product-1' }));

    expect(response.status).toBe(200);
    expect(mocks.tx.product.update).toHaveBeenCalledWith({
      where: { id: 'product-1' },
      data: { isActive: false },
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalled();
  });
});
