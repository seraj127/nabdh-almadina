import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));

import { POST } from './route';

describe('carrier sync fail-closed safeguard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it('does not report a successful no-op as a completed carrier sync', async () => {
    const response = await POST(new NextRequest('http://localhost/api/shipping/sync', { method: 'POST' }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_SYNC_UNAVAILABLE' });
  });
});
