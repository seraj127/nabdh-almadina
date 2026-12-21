import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/serialize', () => ({ serializeDecimal: (value: unknown) => value }));

import { PATCH, POST } from './route';

describe('admin shipment creation fail-closed safeguard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it('does not create or mark a local shipment before carrier confirmation', async () => {
    const response = await POST(new NextRequest('http://localhost/api/admin/shipping/shipments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 'order-1', carrierId: 'carrier-1', trackingNumber: 'MANUAL-123' }),
    }));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_CONFIRMATION_REQUIRED' });
  });
  it('does not accept manual shipment status or COD updates without carrier confirmation', async () => {
    const response = await PATCH(new NextRequest('http://localhost/api/admin/shipping/shipments', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'shipment-1', status: 'delivered', codCollected: true, codCollectionReference: 'RECEIPT-1' }),
    }));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_CONFIRMATION_REQUIRED' });
  });
});
