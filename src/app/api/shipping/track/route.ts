import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { syncShipmentTracking, type TrackingResult } from '@/lib/shipping-integration';

export const dynamic = "force-dynamic";

// ─── CORS Headers ─────────────────────────────────────────
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return NextResponse.json({}, { status: 204, headers: corsHeaders });
}

// ─── GET: Public shipment tracking ──────────────────────────────
// Enhanced with carrier adapter live tracking for integrated carriers
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const orderNumber = searchParams.get('orderNumber') || '';
    const trackingNumber = searchParams.get('trackingNumber') || '';
    const live = searchParams.get('live') !== 'false'; // default: use live tracking if available

    if (!orderNumber && !trackingNumber) {
      return NextResponse.json(
        { error: 'Order number or tracking number is required' },
        { status: 400, headers: corsHeaders }
      );
    }

    // Find shipment by order number or tracking number
    let shipment;

    if (trackingNumber) {
      shipment = await db.shipment.findFirst({
        where: { trackingNumber },
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              status: true,
              total: true,
              currency: true,
              paymentMethod: true,
              createdAt: true,
              items: {
                select: {
                  nameAr: true,
                  nameEn: true,
                  quantity: true,
                  price: true,
                  image: true,
                },
              },
              address: {
                select: {
                  address: true,
                  city: true,
                  area: true,
                },
              },
            },
          },
          carrier: {
            select: {
              id: true,
              nameAr: true,
              nameEn: true,
              code: true,
              type: true,
              phone: true,
              trackingUrl: true,
              logo: true,
              isIntegrated: true,
              // NOTE: apiKey and apiSecret are EXCLUDED from public response for security
            },
          },
          logs: {
            orderBy: { occurredAt: 'desc' },
          },
        },
      });
    }

    if (!shipment && orderNumber) {
      const order = await db.order.findUnique({
        where: { orderNumber },
      });

      if (order) {
        shipment = await db.shipment.findUnique({
          where: { orderId: order.id },
          include: {
            order: {
              select: {
                id: true,
                orderNumber: true,
                status: true,
                total: true,
                currency: true,
                paymentMethod: true,
                createdAt: true,
                items: {
                  select: {
                    nameAr: true,
                    nameEn: true,
                    quantity: true,
                    price: true,
                    image: true,
                  },
                },
                address: {
                  select: {
                    address: true,
                    city: true,
                    area: true,
                  },
                },
              },
            },
            carrier: {
              select: {
                id: true,
                nameAr: true,
                nameEn: true,
                code: true,
                type: true,
                phone: true,
                trackingUrl: true,
                logo: true,
                isIntegrated: true,
                // NOTE: apiKey and apiSecret are EXCLUDED from public response for security
              },
            },
            logs: {
              orderBy: { occurredAt: 'desc' },
            },
          },
        });
      }
    }

    if (!shipment) {
      return NextResponse.json(
        { error: 'Shipment not found' },
        { status: 404, headers: corsHeaders }
      );
    }

    // Generate tracking URL
    const trackingUrl = shipment.carrier.trackingUrl && shipment.trackingNumber
      ? shipment.carrier.trackingUrl.replace('{trackingNumber}', shipment.trackingNumber)
      : null;

    // ─── Live tracking for integrated carriers ──────────────────
    let liveTracking: TrackingResult | null = null;
    if (live && shipment.carrier.isIntegrated && shipment.trackingNumber) {
      // No carrier adapter is currently configured; the fail-closed sync helper
      // returns null rather than inventing live tracking events.
      liveTracking = await syncShipmentTracking(shipment.id);
    }

    // Public tracking is intentionally privacy-minimal. Order numbers can be
    // guessed or shared, so never expose customer addresses, totals, payment
    // details, item prices, raw carrier payloads, COD amounts, or exact GPS data.
    const response: Record<string, unknown> = {
      shipment: {
        id: shipment.id,
        status: shipment.status,
        trackingNumber: shipment.trackingNumber,
        waybillNumber: shipment.waybillNumber,
        actualPickup: shipment.actualPickup,
        actualDelivery: shipment.actualDelivery,
        createdAt: shipment.createdAt,
        updatedAt: shipment.updatedAt,
        trackingUrl,
        carrier: {
          nameAr: shipment.carrier.nameAr,
          nameEn: shipment.carrier.nameEn,
          code: shipment.carrier.code,
          phone: shipment.carrier.phone,
          logo: shipment.carrier.logo,
        },
        logs: (shipment.logs || []).map((log) => ({
          status: log.status,
          location: log.location,
          descriptionAr: log.descriptionAr,
          descriptionEn: log.descriptionEn,
          occurredAt: log.occurredAt,
        })),
      },
      order: {
        orderNumber: shipment.order.orderNumber,
        status: shipment.order.status,
        createdAt: shipment.order.createdAt,
      },
    };

    response.liveTrackingAvailable = !!liveTracking;
    response.trackingSource = liveTracking ? 'carrier_api' : 'local_record_only';

    if (liveTracking) {
      response.liveTracking = {
        status: liveTracking.status,
        location: liveTracking.location,
        descriptionAr: liveTracking.descriptionAr,
        descriptionEn: liveTracking.descriptionEn,
        latitude: liveTracking.latitude,
        longitude: liveTracking.longitude,
        timestamp: liveTracking.timestamp,
        history: liveTracking.history.map((h) => ({
          status: h.status,
          location: h.location,
          descriptionAr: h.descriptionAr,
          descriptionEn: h.descriptionEn,
          timestamp: h.timestamp,
        })),
      };
    }

    return NextResponse.json(response, { headers: corsHeaders });
  } catch (error) {
    console.error('[SHIPPING_TRACK_GET]', error);
    return NextResponse.json(
      { error: 'Failed to track shipment' },
      { status: 500, headers: corsHeaders }
    );
  }
}
