import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/serialize', () => ({ serializeDecimal: (value: unknown) => value }));

import { PUT, DELETE } from './route';

describe('legacy delivery-zone mutation protection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('requires admin authentication before rejecting policy mutation', async () => {
    mocks.requireAdmin.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    const response = await PUT(new NextRequest('http://localhost/api/delivery-zones/zone-1', { method: 'PUT' }), { params: Promise.resolve({ id: 'zone-1' }) });
    expect(response.status).toBe(401);
  });

  it.each(['PUT', 'DELETE'])('rejects authenticated %s mutations of fixed delivery policy', async (method) => {
    mocks.requireAdmin.mockResolvedValue(null);
    const request = new NextRequest('http://localhost/api/delivery-zones/zone-1', { method });
    const response = method === 'PUT'
      ? await PUT(request, { params: Promise.resolve({ id: 'zone-1' }) })
      : await DELETE(request, { params: Promise.resolve({ id: 'zone-1' }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'DELIVERY_POLICY_FIXED' });
  });
});
