import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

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

describe('order request payload validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'test');
    mocks.requireAuth.mockResolvedValue({ userId: 'user-1' });
  });

  const requestWith = (body: string) => new NextRequest('http://localhost/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });

  it.each(['null', '[]', '"text"', '42'])('rejects non-object JSON body: %s', async (body) => {
    const response = await POST(requestWith(body));
    expect(response.status).toBe(400);
  });

  it('rejects malformed JSON and non-object order items', async () => {
    const malformedJson = await POST(requestWith('{'));
    const nullItem = await POST(requestWith(JSON.stringify({ items: [null] })));
    const arrayItem = await POST(requestWith(JSON.stringify({ items: [[]] })));
    expect(malformedJson.status).toBe(400);
    expect(nullItem.status).toBe(400);
    expect(arrayItem.status).toBe(400);
  });

  it('rejects invalid optional field types before database access', async () => {
    const invalidCoupon = await POST(requestWith(JSON.stringify({
      items: [{ productId: 'product-1', quantity: 1 }],
      couponCode: 42,
    })));
    const invalidPayment = await POST(requestWith(JSON.stringify({
      items: [{ productId: 'product-1', quantity: 1 }],
      paymentMethod: 42,
    })));
    expect(invalidCoupon.status).toBe(400);
    expect(invalidPayment.status).toBe(400);
  });
});
