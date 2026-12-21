import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  getEmailLogs: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/email', () => ({ getEmailLogs: mocks.getEmailLogs }));

import { GET } from './route';

describe('admin email log pagination safeguards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getEmailLogs.mockResolvedValue({ logs: [], total: 0 });
  });

  it('uses defaults and caps page size at 100', async () => {
    const response = await GET(new NextRequest('http://localhost/api/admin/email/logs?limit=5000'));

    expect(response.status).toBe(200);
    expect(mocks.getEmailLogs).toHaveBeenCalledWith(undefined, 100, 0);
  });

  it.each(['0', '-1', '1.5', 'abc', '1e6'])('rejects invalid limit %s', async (limit) => {
    const response = await GET(new NextRequest(`http://localhost/api/admin/email/logs?limit=${encodeURIComponent(limit)}`));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_PAGINATION' });
    expect(mocks.getEmailLogs).not.toHaveBeenCalled();
  });

  it.each(['0', '-2', '2.5', 'abc', '9007199254740992'])('rejects invalid page %s', async (page) => {
    const response = await GET(new NextRequest(`http://localhost/api/admin/email/logs?page=${encodeURIComponent(page)}`));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_PAGINATION' });
    expect(mocks.getEmailLogs).not.toHaveBeenCalled();
  });

  it('rejects pages that produce offsets beyond the supported range', async () => {
    const response = await GET(new NextRequest('http://localhost/api/admin/email/logs?page=20002&limit=50'));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'PAGINATION_OUT_OF_RANGE' });
    expect(mocks.getEmailLogs).not.toHaveBeenCalled();
  });

  it('rejects an excessively long user id filter', async () => {
    const userId = 'x'.repeat(129);
    const response = await GET(new NextRequest(`http://localhost/api/admin/email/logs?userId=${userId}`));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_USER_ID' });
    expect(mocks.getEmailLogs).not.toHaveBeenCalled();
  });
});
