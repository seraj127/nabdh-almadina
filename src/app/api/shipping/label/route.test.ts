import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({ db: {} }));

import { GET } from './route';

describe('carrier label fail-closed safeguard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it('does not present a tracking number as a generated carrier label', async () => {
    const response = await GET(new NextRequest('http://localhost/api/shipping/label?trackingNumber=FAKE-123'));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'CARRIER_LABEL_UNAVAILABLE' });
  });
});
