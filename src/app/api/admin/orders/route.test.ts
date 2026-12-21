import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/serialize', () => ({ serializeDecimal: (value: unknown) => value }));

import { PATCH } from './route';

describe('legacy admin orders status writer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it('is disabled so it cannot bypass cancellation, carrier, or refund safeguards', async () => {
    const response = await PATCH(new NextRequest('http://localhost/api/admin/orders', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'order-1', status: 'delivered' }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'ORDER_STATUS_ENDPOINT_DISABLED' });
  });
});
