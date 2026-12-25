import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── PUT: Update a delivery zone (SEC-02 — admin only) ───
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // SEC-02: تعديل جدول أسعار التوصيل للمشرفين فقط — كان مكشوفاً للعامة.
    const authError = await requireAdmin(request);
    if (authError) return authError;

    const { id } = await params;
    const body = await request.json();

    const existing = await db.deliveryZone.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json(
        { error: 'Delivery zone not found' },
        { status: 404 }
      );
    }

    // §5.5/§3: جدول الأسعار لا يقبل رسماً غير موجب — لا توصيل مجاني.
    if (body.fee !== undefined) {
      const feeNum = Number(body.fee);
      if (!Number.isFinite(feeNum) || feeNum <= 0) {
        return NextResponse.json(
          { error: 'رسوم التوصيل يجب أن تكون رقماً أكبر من صفر', code: 'FEE_CONFLICT' },
          { status: 400 }
        );
      }
    }

    const zone = await db.deliveryZone.update({
      where: { id },
      data: {
        ...(body.nameAr !== undefined && { nameAr: body.nameAr }),
        ...(body.nameEn !== undefined && { nameEn: body.nameEn }),
        ...(body.city !== undefined && { city: body.city }),
        ...(body.area !== undefined && { area: body.area }),
        ...(body.fee !== undefined && { fee: body.fee }),
        ...(body.freeAbove !== undefined && { freeAbove: body.freeAbove }),
        ...(body.estimatedDays !== undefined && { estimatedDays: body.estimatedDays }),
        ...(body.isActive !== undefined && { isActive: body.isActive }),
      },
    });

    return NextResponse.json(serializeDecimal({ zone }));
  } catch (error) {
    console.error('[DELIVERY_ZONES_PUT]', error);
    return NextResponse.json(
      { error: 'Failed to update delivery zone' },
      { status: 500 }
    );
  }
}

// ─── DELETE: Delete a delivery zone (SEC-02 — admin only) ───
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // SEC-02: حذف مناطق التوصيل للمشرفين فقط.
    const authError = await requireAdmin(request);
    if (authError) return authError;

    const { id } = await params;

    const existing = await db.deliveryZone.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json(
        { error: 'Delivery zone not found' },
        { status: 404 }
      );
    }

    await db.deliveryZone.delete({ where: { id } });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[DELIVERY_ZONES_DELETE]', error);
    return NextResponse.json(
      { error: 'Failed to delete delivery zone' },
      { status: 500 }
    );
  }
}
