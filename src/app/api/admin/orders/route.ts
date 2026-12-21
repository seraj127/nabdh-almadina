import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── GET: List all orders with pagination and filters ───
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || '';
    const limit = parseInt(searchParams.get('limit') || '50', 10);
    const offset = parseInt(searchParams.get('offset') || '0', 10);

    const where: Record<string, unknown> = {};

    // Search by order number
    if (search) {
      where.orderNumber = { contains: search };
    }

    // Filter by status
    if (status) {
      where.status = status;
    }

    const [orders, total] = await Promise.all([
      db.order.findMany({
        where,
        include: {
          user: {
            select: { id: true, name: true, phone: true, email: true },
          },
          items: true,
          statusLog: {
            orderBy: { createdAt: 'desc' },
            take: 5,
          },
          shipment: {
            include: {
              carrier: {
                select: { id: true, nameAr: true, nameEn: true, code: true, trackingUrl: true },
              },
              logs: {
                orderBy: { occurredAt: 'desc' },
                take: 3,
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.order.count({ where }),
    ]);

    return NextResponse.json({
      orders: serializeDecimal(orders),
      total,
    });
  } catch (error) {
    console.error('[ADMIN_ORDERS_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch orders' },
      { status: 500 }
    );
  }
}

// ─── PATCH: Disabled legacy status writer ───
// The old collection-level writer bypassed cancellation side-effects,
// carrier confirmation, refund safeguards, and transition validation.
// Read-only listing remains available; use the per-order guarded endpoint.
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  return NextResponse.json(
    { error: 'استخدم مسار تعديل الطلب الفردي؛ مسار التعديل القديم متوقف', code: 'ORDER_STATUS_ENDPOINT_DISABLED' },
    { status: 409 }
  );
}
