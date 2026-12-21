import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    shippingCarrier: { findUnique: mocks.findUnique },
    shipment: { findFirst: mocks.findFirst },
    $transaction: mocks.transaction,
  },
}));

import { POST } from './route';

describe('carrier webhook fail-closed safeguard', () => {
  it('rejects carrier status callbacks until signature and event contracts are verified', async () => {
    const response = await POST(new NextRequest('http://localhost/api/shipping/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Carrier-Code': 'unconfigured-carrier' },
      body: JSON.stringify({ carrierCode: 'unconfigured-carrier', trackingNumber: 'TRACK-1', status: 'delivered' }),
    }));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_WEBHOOK_UNAVAILABLE' });
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects unsigned callbacks without touching persistence', async () => {
    const response = await POST(new NextRequest('http://localhost/api/shipping/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ carrierCode: 'libya_post', trackingNumber: 'TRACK-2', status: 'delivered' }),
    }));

    expect(response.status).toBe(503);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
