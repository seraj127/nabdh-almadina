import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));

import { POST } from './route';

describe('admin synthetic seed endpoint safeguard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it('refuses to create synthetic business records even when called by an admin', async () => {
    const response = await POST(new NextRequest('http://localhost/api/admin/seed', {
      method: 'POST',
    }));

    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ code: 'ADMIN_SEED_DISABLED' });
  });

  it('checks admin authentication before returning the disabled response', async () => {
    const authResponse = new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    mocks.requireAdmin.mockResolvedValue(authResponse);

    const response = await POST(new NextRequest('http://localhost/api/admin/seed', { method: 'POST' }));

    expect(response).toBe(authResponse);
  });
});
