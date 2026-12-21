import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── GET: List shipments with filters ───────────────────────────
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || '';
    const carrierId = searchParams.get('carrierId') || '';
    const search = searchParams.get('search') || '';
    const limit = parseInt(searchParams.get('limit') || '20', 10);
    const offset = parseInt(searchParams.get('offset') || '0', 10);

    const where: Record<string, unknown> = {};
    if (status) where.status = status;
    if (carrierId) where.carrierId = carrierId;
    if (search) {
      where.OR = [
        { trackingNumber: { contains: search } },
        { waybillNumber: { contains: search } },
        { order: { orderNumber: { contains: search } } },
      ];
    }

    const [shipments, total] = await Promise.all([
      db.shipment.findMany({
        where,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              status: true,
              total: true,
              paymentMethod: true,
              user: { select: { id: true, name: true, phone: true } },
              address: true,
            },
          },
          carrier: {
            select: {
              id: true,
              nameAr: true,
              nameEn: true,
              code: true,
              type: true,
              trackingUrl: true,
            },
          },
          logs: {
            orderBy: { occurredAt: 'desc' },
            take: 5,
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.shipment.count({ where }),
    ]);

    return NextResponse.json({
      shipments: serializeDecimal(shipments),
      total,
    });
  } catch (error) {
    console.error('[SHIPMENTS_GET]', error);
    return NextResponse.json({ error: 'Failed to fetch shipments' }, { status: 500 });
  }
}

// ─── POST: Create a shipment for an order ───────────────────────
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  // This legacy endpoint wrote a local shipment and marked the order shipped
  // before carrier confirmation. Keep it closed until a real carrier API contract
  // is selected, implemented, and verified.
  return NextResponse.json({
    error: 'Shipment creation is disabled until a verified carrier integration is configured.',
    code: 'CARRIER_CONFIRMATION_REQUIRED',
  }, { status: 503 });
}

// ─── PATCH: Update shipment status ──────────────────────────────
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  // Manual status, tracking-number, and COD updates cannot prove carrier-side
  // events or settlement. Keep this mutation route closed until the verified
  // primary-carrier API and reconciliation contract are implemented.
  return NextResponse.json({
    error: 'Shipment status and COD updates require verified carrier confirmation.',
    code: 'CARRIER_CONFIRMATION_REQUIRED',
  }, { status: 503 });
}
