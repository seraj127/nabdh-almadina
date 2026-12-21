import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  otpFindFirst: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: mocks.userFindUnique },
    oTPVerification: { findFirst: mocks.otpFindFirst },
    $transaction: mocks.transaction,
  },
}));
vi.mock('bcryptjs', () => ({ default: { genSalt: vi.fn().mockResolvedValue('salt'), hash: vi.fn().mockResolvedValue('hashed-password') } }));

import { POST } from './route';

describe('forgot password safeguards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not claim an OTP was sent in production without an SMS provider', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const response = await POST(new NextRequest('http://localhost/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'send', phone: '0912345678' }),
    }));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'OTP_DELIVERY_UNAVAILABLE' });
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it('consumes the verified, unexpired OTP in the same transaction as password reset', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    mocks.otpFindFirst.mockResolvedValue({ id: 'otp-1', phone: '0912345678', code: '123456', verified: true, expiresAt: new Date(Date.now() + 60_000) });
    mocks.userFindUnique.mockResolvedValue({ id: 'user-1' });
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const update = vi.fn().mockResolvedValue({ id: 'user-1' });
    mocks.transaction.mockImplementation(async (callback) => callback({
      oTPVerification: { deleteMany },
      user: { update },
    }));

    const response = await POST(new NextRequest('http://localhost/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset', phone: '0912345678', code: '123456', newPassword: 'NewStrongPassword123!' }),
    }));

    expect(response.status).toBe(200);
    expect(deleteMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'otp-1', verified: true, expiresAt: expect.objectContaining({ gt: expect.any(Date) }) }) }));
    expect(update).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { passwordHash: 'hashed-password' } });
  });
});
