import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// GET /api/admin/delivery-zones — List all delivery zones (including inactive)
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const zones = await db.deliveryZone.findMany({
      orderBy: [{ city: 'asc' }, { nameAr: 'asc' }],
    });

    return NextResponse.json({ zones: serializeDecimal(zones) });
  } catch (error) {
    console.error('Error fetching delivery zones:', error);
    return NextResponse.json(
      { error: 'Failed to fetch delivery zones' },
      { status: 500 }
    );
  }
}

// POST /api/admin/delivery-zones — disabled because delivery policy is fixed
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  return NextResponse.json(
    { error: 'سياسة مناطق التوصيل وأسعارها ثابتة؛ لا يُسمح بتعديلها من لوحة الإدارة', code: 'DELIVERY_POLICY_FIXED' },
    { status: 409 }
  );
}

// PATCH /api/admin/delivery-zones — disabled because delivery policy is fixed
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  return NextResponse.json(
    { error: 'سياسة مناطق التوصيل وأسعارها ثابتة؛ لا يُسمح بتعديلها من لوحة الإدارة', code: 'DELIVERY_POLICY_FIXED' },
    { status: 409 }
  );
}

// DELETE /api/admin/delivery-zones — disabled because delivery policy is fixed
export async function DELETE(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  return NextResponse.json(
    { error: 'سياسة مناطق التوصيل وأسعارها ثابتة؛ لا يُسمح بتعديلها من لوحة الإدارة', code: 'DELIVERY_POLICY_FIXED' },
    { status: 409 }
  );
}
