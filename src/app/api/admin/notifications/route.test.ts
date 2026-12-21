import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mocks.requireAdmin,
  getAdminActorId: vi.fn().mockResolvedValue('admin-1'),
}));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/push-notifications', () => ({
  sendPushNotification: vi.fn(),
  sendMulticastPush: vi.fn(),
}));
vi.mock('@/lib/email', () => ({
  notificationTypeToEmailTemplate: vi.fn(),
  sendEmailToUser: vi.fn(),
}));

import { DELETE } from './route';

describe('admin notification deletion safeguard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
  });

  it('preserves notification and read history by refusing hard deletion', async () => {
    const response = await DELETE(new NextRequest('http://localhost/api/admin/notifications', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'notification-1' }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'NOTIFICATION_DELETE_DISABLED' });
  });

  it('requires admin authentication before returning the deletion safeguard', async () => {
    const authResponse = new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    mocks.requireAdmin.mockResolvedValue(authResponse);

    const response = await DELETE(new NextRequest('http://localhost/api/admin/notifications', { method: 'DELETE' }));

    expect(response).toBe(authResponse);
  });
});
