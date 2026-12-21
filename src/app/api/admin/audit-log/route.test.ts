import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({
  db: { auditLog: { findMany: mocks.findMany, count: mocks.count } },
}));
vi.mock('@/lib/serialize', () => ({ serializeDecimal: (value: unknown) => value }));

import { GET } from './route';

describe('admin audit log pagination safeguards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.findMany.mockResolvedValue([]);
    mocks.count.mockResolvedValue(0);
  });

  it('caps requested page size at 100', async () => {
    const response = await GET(new NextRequest('http://localhost/api/admin/audit-log?limit=5000&offset=0'));

    expect(response.status).toBe(200);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100, skip: 0 }));
  });

  it.each(['-1', '1.5', 'abc', '1e6'])('rejects invalid limit %s', async (limit) => {
    const response = await GET(new NextRequest(`http://localhost/api/admin/audit-log?limit=${encodeURIComponent(limit)}`));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_PAGINATION' });
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it('rejects excessively large offsets', async () => {
    const response = await GET(new NextRequest('http://localhost/api/admin/audit-log?offset=1000001'));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'PAGINATION_OUT_OF_RANGE' });
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});
