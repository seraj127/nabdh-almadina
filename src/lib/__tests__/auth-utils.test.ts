import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  verifySessionToken: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock('@/lib/jwt-session', () => ({
  verifySessionToken: mocks.verifySessionToken,
}));
vi.mock('@/lib/db', () => ({
  db: {
    user: {
      findUnique: mocks.userFindUnique,
    },
  },
}));
vi.mock('@/lib/phone-utils', () => ({
  normalizePhone: vi.fn((value: string) => value),
  getPhoneVariants: vi.fn((value: string) => [value]),
}));

import { getAdminActorId, getSessionUser, requireAdmin } from '../auth-utils';

function request(headers: Record<string, string> = {}, cookie?: string) {
  return new NextRequest('http://localhost/api/admin/test', {
    headers: {
      ...headers,
      ...(cookie ? { cookie } : {}),
    },
  });
}

describe('admin audit actor identity', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.verifySessionToken.mockResolvedValue(null);
    mocks.userFindUnique.mockResolvedValue({ role: 'admin', isActive: true });
  });

  it('never trusts a forged x-user-id header without a verified session', async () => {
    const req = request({ 'x-user-id': 'attacker-controlled-id' });

    await expect(getSessionUser(req)).resolves.toBeNull();
    await expect(getAdminActorId(req)).resolves.toBeUndefined();
    expect(mocks.verifySessionToken).not.toHaveBeenCalled();
  });

  it('attributes admin actions to the verified bearer-token subject, not x-user-id', async () => {
    mocks.verifySessionToken.mockResolvedValue({
      userId: 'verified-admin-id',
      role: 'admin',
      phone: '+218910000001',
      platform: 'admin',
    });

    const req = request({
      authorization: 'Bearer signed-session-token',
      'x-user-id': 'attacker-controlled-id',
    });

    await expect(getAdminActorId(req)).resolves.toBe('verified-admin-id');
    expect(mocks.verifySessionToken).toHaveBeenCalledWith('signed-session-token');
  });

  it('requires an active admin database account even with a valid JWT', async () => {
    mocks.verifySessionToken.mockResolvedValue({
      userId: 'verified-admin-id',
      role: 'admin',
      phone: '+218910000001',
      platform: 'admin',
    });
    mocks.userFindUnique.mockResolvedValue({ role: 'admin', isActive: false });

    const response = await requireAdmin(request({
      authorization: 'Bearer signed-session-token',
      'x-user-id': 'attacker-controlled-id',
    }));

    expect(response?.status).toBe(401);
    expect(mocks.userFindUnique).toHaveBeenCalledWith({
      where: { id: 'verified-admin-id' },
      select: { role: true, isActive: true },
    });
  });
});
