import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const tx = {
    shippingCarrier: { create: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    requireAdmin: vi.fn(),
    getAdminActorId: vi.fn(),
    findUnique: vi.fn(),
    countShipments: vi.fn(),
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
    shippingCarrier: { findUnique: mocks.findUnique },
    shipment: { count: mocks.countShipments },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { PATCH, DELETE } from './route';

function request(method: string, body?: Record<string, unknown>, url = 'http://localhost/api/admin/shipping/carriers') {
  return new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

describe('admin carrier safeguards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.findUnique.mockResolvedValue({ id: 'carrier-1', code: 'MAIN', apiKey: 'secret', apiSecret: 'secret2' });
    mocks.countShipments.mockResolvedValue(0);
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.shippingCarrier.update.mockResolvedValue({ id: 'carrier-1', isActive: false });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects empty and unsupported carrier updates', async () => {
    const response = await PATCH(request('PATCH', { id: 'carrier-1', unexpected: true }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'EMPTY_CARRIER_UPDATE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('allowlists carrier updates and writes audit atomically', async () => {
    const response = await PATCH(request('PATCH', {
      id: 'carrier-1',
      nameEn: 'Main carrier',
      unexpected: 'ignored',
    }));

    expect(response.status).toBe(200);
    expect(mocks.tx.shippingCarrier.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'carrier-1' },
      data: { nameEn: 'Main carrier' },
    }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalled();
  });

  it('deactivates a carrier instead of deleting shipment history', async () => {
    const response = await DELETE(request('DELETE', undefined, 'http://localhost/api/admin/shipping/carriers?id=carrier-1'));

    expect(response.status).toBe(200);
    expect(mocks.tx.shippingCarrier.update).toHaveBeenCalledWith({
      where: { id: 'carrier-1' },
      data: { isActive: false },
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalled();
  });
});
