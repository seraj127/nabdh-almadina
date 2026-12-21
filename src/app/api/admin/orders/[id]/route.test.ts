import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  findUnique: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({
  db: {
    order: { findUnique: mocks.findUnique },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({ serializeDecimal: (value: unknown) => value }));
vi.mock('@/lib/push-notifications', () => ({ sendPushNotification: vi.fn() }));
vi.mock('@/lib/email', () => ({ notificationTypeToEmailTemplate: vi.fn(), sendEmailToUser: vi.fn() }));

import { PATCH } from './route';

describe('admin order carrier-confirmation safeguard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.findUnique.mockResolvedValue({ id: 'order-1', status: 'processing', items: [] });
  });

  it.each(['confirmed', 'processing', 'shipped', 'delivered'])('rejects manual %s status without carrier confirmation', async (status) => {
    const response = await PATCH(
      new NextRequest('http://localhost/api/admin/orders/order-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      }),
      { params: Promise.resolve({ id: 'order-1' }) },
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_CONFIRMATION_REQUIRED' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it('does not cancel an order already accepted by the carrier', async () => {
    mocks.findUnique.mockResolvedValue({ id: 'order-1', status: 'confirmed', items: [] });
    const response = await PATCH(
      new NextRequest('http://localhost/api/admin/orders/order-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'cancelled' }),
      }),
      { params: Promise.resolve({ id: 'order-1' }) },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_CANCELLATION_REQUIRED' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

});
