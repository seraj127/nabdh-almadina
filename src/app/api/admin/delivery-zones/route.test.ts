import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/serialize', () => ({ serializeDecimal: (value: unknown) => value }));

import { POST, PATCH, DELETE } from './route';

describe('admin delivery-zone policy lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it.each(['POST', 'PATCH', 'DELETE'])('rejects %s mutation while policy is fixed', async (method) => {
    const request = new NextRequest('http://localhost/api/admin/delivery-zones', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'zone-1', city: 'بنغازي', fee: 0, freeAbove: 1 }),
    });
    const response = method === 'POST' ? await POST(request) : method === 'PATCH' ? await PATCH(request) : await DELETE(request);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'DELIVERY_POLICY_FIXED' });
  });
});
