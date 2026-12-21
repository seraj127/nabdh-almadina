import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), findUnique: vi.fn(), sync: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { shipment: { findFirst: mocks.findFirst, findUnique: mocks.findUnique }, order: { findUnique: mocks.findUnique } } }));
vi.mock('@/lib/shipping-integration', () => ({ syncShipmentTracking: mocks.sync }));

import { GET } from './route';

describe('public shipment tracking privacy', () => {
  it('does not expose customer address, order value, payment data, item prices, COD, raw payload, or GPS coordinates', async () => {
    mocks.findFirst.mockResolvedValue({
      id: 'shipment-1',
      status: 'in_transit',
      trackingNumber: 'TRACK-123',
      waybillNumber: 'WB-123',
      codAmount: 250,
      codCollected: false,
      carrierData: '{"secret":"raw-carrier-payload"}',
      actualPickup: null,
      actualDelivery: null,
      createdAt: new Date('2026-12-01T10:00:00Z'),
      updatedAt: new Date('2026-12-02T10:00:00Z'),
      carrier: { nameAr: 'الناقل', nameEn: 'Carrier', code: 'carrier', phone: '0912345678', isIntegrated: true, logo: '/carrier.png', trackingUrl: 'https://carrier.example/track/{trackingNumber}' },
      order: {
        id: 'order-1', orderNumber: 'NM-20261201-0001', status: 'shipped', total: 250, currency: 'LYD', paymentMethod: 'cod', createdAt: new Date('2026-12-01T09:00:00Z'),
        items: [{ nameAr: 'منتج خاص', quantity: 2, price: 125, image: '/private.png' }],
        address: { address: 'عنوان العميل الخاص', city: 'طرابلس', area: 'تاجوراء' },
      },
      logs: [{ id: 'log-1', status: 'in_transit', location: 'Tripoli Hub', descriptionAr: 'في الطريق', descriptionEn: 'In transit', latitude: 32.8, longitude: 13.2, occurredAt: new Date('2026-12-02T10:00:00Z') }],
    });
    mocks.sync.mockResolvedValue({ status: 'in_transit', location: 'Tripoli Hub', descriptionAr: 'في الطريق', descriptionEn: 'In transit', latitude: 32.8, longitude: 13.2, timestamp: new Date('2026-12-02T10:00:00Z'), history: [] });

    const response = await GET(new NextRequest('http://localhost/api/shipping/track?trackingNumber=TRACK-123'));
    const payload = await response.json();
    const serialized = JSON.stringify(payload);

    expect(response.status).toBe(200);
    expect(payload.order).toMatchObject({ orderNumber: 'NM-20261201-0001', status: 'shipped' });
    expect(payload.shipment.logs[0]).toMatchObject({ status: 'in_transit', location: 'Tripoli Hub' });
    expect(payload.liveTrackingAvailable).toBe(true);
    expect(payload.liveTracking).not.toHaveProperty('latitude');
    expect(payload.liveTracking).not.toHaveProperty('longitude');
    for (const privateValue of ['عنوان العميل الخاص', '250', '0912345678', 'raw-carrier-payload', '32.8', '13.2', 'منتج خاص']) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(payload.shipment).not.toHaveProperty('codAmount');
    expect(payload.shipment).not.toHaveProperty('carrierData');
  });
});
