import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  db: {
    contactMessage: {
      create: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
  },
  requireAdmin: vi.fn(),
  getSessionUser: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: mocks.db }));
vi.mock('@/lib/auth-utils', () => ({ requireAdmin: mocks.requireAdmin, getSessionUser: mocks.getSessionUser }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { GET, POST } from '../route';

function postRequest(body: unknown) {
  return new NextRequest('http://localhost/api/contact', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '192.0.2.10' },
    body: JSON.stringify(body),
  });
}

describe('/api/contact', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkRateLimit.mockReturnValue(null);
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getSessionUser.mockResolvedValue(null);
    mocks.db.contactMessage.create.mockResolvedValue({ id: 'message-1' });
    mocks.db.contactMessage.findMany.mockResolvedValue([]);
    mocks.db.contactMessage.count.mockResolvedValue(0);
  });

  it('does not expose customer contact messages without admin authorization', async () => {
    mocks.requireAdmin.mockResolvedValue(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    );

    const response = await GET(new NextRequest('http://localhost/api/contact'));

    expect(response.status).toBe(401);
    expect(mocks.db.contactMessage.findMany).not.toHaveBeenCalled();
    expect(mocks.db.contactMessage.count).not.toHaveBeenCalled();
  });

  it('rate limits public contact submissions', async () => {
    mocks.checkRateLimit.mockReturnValue(
      NextResponse.json({ error: 'Too many requests' }, { status: 429 })
    );

    const response = await POST(postRequest({
      name: 'Customer',
      phone: '0912345678',
      email: 'customer@example.com',
      message: 'Please contact me',
    }));

    expect(response.status).toBe(429);
    expect(mocks.db.contactMessage.create).not.toHaveBeenCalled();
  });

  it('requires a phone number before storing a message', async () => {
    const response = await POST(postRequest({
      name: 'Customer',
      email: 'customer@example.com',
      message: 'Please contact me',
    }));

    expect(response.status).toBe(400);
    expect(mocks.db.contactMessage.create).not.toHaveBeenCalled();
  });

  it('does not trust a client-supplied userId', async () => {
    const response = await POST(postRequest({
      name: ' Customer ',
      phone: ' 0912345678 ',
      email: 'customer@example.com',
      category: 'contact.categoryReturn',
      subject: 'Return request',
      message: ' Please contact me ',
      userId: 'another-users-id',
    }));

    expect(response.status).toBe(201);
    expect(mocks.db.contactMessage.create).toHaveBeenCalledWith({
      data: {
        name: 'Customer',
        phone: '0912345678',
        email: 'customer@example.com',
        category: 'return',
        subject: 'Return request',
        message: 'Please contact me',
        userId: null,
      },
    });
  });
});
