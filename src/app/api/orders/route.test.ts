import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAuth: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAuth: mocks.requireAuth }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/email', () => ({ sendEmailToUser: vi.fn() }));
vi.mock('@/lib/delivery-pricing', () => ({ resolveDeliveryPricing: vi.fn() }));

import { POST } from './route';

describe('production order carrier reservation safeguard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'production');
    mocks.requireAuth.mockResolvedValue({ userId: 'user-1' });
  });

  it('does not create or reserve an order without a carrier warehouse reservation API', async () => {
    const response = await POST(new NextRequest('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ productId: 'product-1', quantity: 1 }], paymentMethod: 'cod' }),
    }));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_RESERVATION_UNAVAILABLE' });
  });
});
