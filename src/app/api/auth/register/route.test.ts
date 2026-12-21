import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDb, mockBcrypt, mockRateLimit, mockCreateResalaPin } = vi.hoisted(() => ({
  mockDb: {
    user: { findUnique: vi.fn() },
    oTPVerification: { create: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
  },
  mockBcrypt: { hash: vi.fn(), compare: vi.fn() },
  mockRateLimit: { checkRateLimit: vi.fn() },
  mockCreateResalaPin: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('bcryptjs', () => ({ default: mockBcrypt }));
vi.mock('@/lib/rate-limit', () => mockRateLimit);
vi.mock('@/lib/auth-utils', () => ({
  normalizePhone: (phone: string) => phone.startsWith('+218') ? phone : '+218' + phone.replace(/^0/, ''),
  getPhoneVariants: (phone: string) => [phone],
}));
vi.mock('@/lib/resala/client', () => ({
  createResalaPin: mockCreateResalaPin,
  normalizeLibyanMobile: (phone: string) => {
    const value = phone.replace(/[\s()-]/g, '').replace(/^\+/, '');
    if (/^09[1-4]\d{7}$/.test(value)) return '218' + value.slice(1);
    if (/^2189[1-4]\d{7}$/.test(value)) return value;
    return null;
  },
}));

import { POST } from './route';
import { NextRequest } from 'next/server';

const request = (body: Record<string, unknown>) => new NextRequest('http://localhost/api/auth/register', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('POST /api/auth/register mandatory SMS verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRateLimit.checkRateLimit.mockReturnValue(null);
    mockDb.user.findUnique.mockResolvedValue(null);
    mockBcrypt.hash.mockResolvedValueOnce('$2otp-hash').mockResolvedValueOnce('$2password-hash');
    mockBcrypt.compare.mockResolvedValue(true);
    mockCreateResalaPin.mockResolvedValue({ pin: '123456' });
    mockDb.oTPVerification.create.mockResolvedValue({
      id: 'otp-1',
      phone: '+218911234567',
      code: 'register:$2otp-hash',
      verified: false,
      expiresAt: new Date(Date.now() + 300000),
    });
    mockDb.oTPVerification.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.oTPVerification.findMany.mockResolvedValue([{
      id: 'otp-1',
      phone: '+218911234567',
      code: 'register:$2otp-hash',
      verified: false,
      expiresAt: new Date(Date.now() + 300000),
    }]);
    mockDb.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({
      oTPVerification: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      user: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({
          id: 'customer-1',
          phone: '+218911234567',
          name: 'Customer Name',
          role: 'customer',
        }),
      },
    }));
  });

  it('sends an SMS and stores only a registration-scoped hash', async () => {
    const response = await POST(request({ action: 'send-otp', phone: '0911234567' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockCreateResalaPin).toHaveBeenCalledWith('+218911234567', {
      serviceName: 'nabdh-registration',
      length: 6,
    });
    expect(mockDb.oTPVerification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        code: 'register:$2otp-hash',
        verified: false,
      }),
    }));
    expect(JSON.stringify(body)).not.toContain('123456');
  });

  it('does not create a customer until a valid registration OTP is supplied', async () => {
    const response = await POST(request({
      action: 'complete',
      name: 'Customer Name',
      phone: '0911234567',
      password: 'secret123',
      code: '123456',
    }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.user).toEqual({
      id: 'customer-1',
      phone: '+218911234567',
      name: 'Customer Name',
      role: 'customer',
    });
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing or invalid OTP without creating an account', async () => {
    mockDb.oTPVerification.findMany.mockResolvedValue([]);
    const response = await POST(request({
      action: 'complete',
      name: 'Customer Name',
      phone: '0911234567',
      password: 'secret123',
      code: '123456',
    }));

    expect(response.status).toBe(401);
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it('rejects an invalid Libyan mobile number before calling Resala', async () => {
    const response = await POST(request({ action: 'send-otp', phone: '0951234567' }));
    expect(response.status).toBe(400);
    expect(mockCreateResalaPin).not.toHaveBeenCalled();
  });

  it('does not reveal whether a phone is already registered', async () => {
    mockDb.user.findUnique.mockResolvedValue({ id: 'existing-user' });
    const response = await POST(request({ action: 'send-otp', phone: '0911234567' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      message: 'A verification code has been sent if the number can receive SMS.',
    });
    expect(mockCreateResalaPin).not.toHaveBeenCalled();
  });
});
