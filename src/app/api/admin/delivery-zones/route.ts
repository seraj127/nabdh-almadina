import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-utils';
import { DELIVERY_REGIONS } from '@/components/mobile/lib/delivery-zones';

export const dynamic = "force-dynamic";

// GET /api/admin/delivery-zones — List all delivery zones (including inactive)
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  const zones = DELIVERY_REGIONS.flatMap((region) =>
    region.zones.map((zone) => ({
      id: zone.id,
      nameAr: zone.nameAr,
      nameEn: zone.nameEn,
      city: region.nameAr,
      area: zone.id === 'tripoli-base' ? '' : zone.nameAr,
      fee: zone.price,
      isActive: true,
    }))
  );

  return NextResponse.json({ zones });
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
