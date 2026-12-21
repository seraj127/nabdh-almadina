import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));

import { GET } from './route';

describe('admin seed endpoint is disabled', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it('does not mutate catalog data through HTTP', async () => {
    const request = new NextRequest('http://localhost/api/admin/seed-categories', { method: 'GET' });
    const response = await GET(request);
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ code: 'SEED_ENDPOINT_DISABLED' });
  });
});
