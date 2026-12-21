import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    product: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    inventoryMovement: {
      create: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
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
  db: {
    product: mocks.tx.product,
    inventoryMovement: mocks.tx.inventoryMovement,
    auditLog: mocks.tx.auditLog,
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { POST } from './route';

function post(body: Record<string, unknown>) {
  return POST(new NextRequest('http://localhost/api/admin/inventory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

describe('admin inventory movement safeguards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.product.findUnique
      .mockResolvedValueOnce({
        id: 'product-1',
        nameAr: 'منتج',
        nameEn: 'Product',
        sku: 'SKU-1',
        stock: 10,
        reservedStock: 3,
        price: 20,
      })
      .mockResolvedValueOnce({
        id: 'product-1',
        nameAr: 'منتج',
        nameEn: 'Product',
        sku: 'SKU-1',
        stock: 6,
        price: 20,
      });
    mocks.tx.product.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.inventoryMovement.create.mockResolvedValue({
      id: 'movement-1',
      type: 'out',
      quantity: 4,
      product: { id: 'product-1', stock: 6 },
    });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects fractional quantities before starting a transaction', async () => {
    const response = await post({ productId: 'product-1', type: 'out', quantity: 1.5 });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_QUANTITY' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects manual reservations and releases while preserving history reads', async () => {
    const response = await post({ productId: 'product-1', type: 'reservation', quantity: 1 });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'MANUAL_RESERVATION_DISABLED' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('does not allow an out movement to consume already-reserved stock', async () => {
    mocks.tx.product.findUnique.mockReset();
    mocks.tx.product.findUnique.mockResolvedValue({
      id: 'product-1',
      nameAr: 'منتج',
      nameEn: 'Product',
      sku: 'SKU-1',
      stock: 10,
      reservedStock: 7,
      price: 20,
    });

    const response = await post({ productId: 'product-1', type: 'out', quantity: 4 });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    expect(mocks.tx.product.updateMany).not.toHaveBeenCalled();
    expect(mocks.tx.inventoryMovement.create).not.toHaveBeenCalled();
  });

  it('uses a compare-and-set stock update and writes movement plus audit in the same transaction', async () => {
    const response = await post({ productId: 'product-1', type: 'out', quantity: 4 });

    expect(response.status).toBe(201);
    expect(mocks.tx.product.updateMany).toHaveBeenCalledWith({
      where: { id: 'product-1', stock: 10, reservedStock: 3 },
      data: { stock: { decrement: 4 } },
    });
    expect(mocks.tx.inventoryMovement.create).toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'admin-1',
        entity: 'InventoryMovement',
        entityId: 'movement-1',
      }),
    }));
  });

  it('returns a conflict when the stock snapshot changes before the conditional update', async () => {
    mocks.tx.product.updateMany.mockResolvedValue({ count: 0 });

    const response = await post({ productId: 'product-1', type: 'out', quantity: 4 });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'INVENTORY_STOCK_CONFLICT' });
    expect(mocks.tx.inventoryMovement.create).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });
});
