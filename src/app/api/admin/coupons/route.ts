import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── GET: List all coupons with search/filter ───
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const isActive = searchParams.get('isActive') || '';
    const type = searchParams.get('type') || '';
    const limit = parseInt(searchParams.get('limit') || '50', 10);
    const offset = parseInt(searchParams.get('offset') || '0', 10);

    const where: Record<string, unknown> = {};

    // Search by code or description
    if (search) {
      where.OR = [
        { code: { contains: search } },
        { descriptionAr: { contains: search } },
        { descriptionEn: { contains: search } },
      ];
    }

    // Filter by active status
    if (isActive === 'true') {
      where.isActive = true;
    } else if (isActive === 'false') {
      where.isActive = false;
    }

    // Filter by type
    if (type) {
      where.type = type;
    }

    const [coupons, total] = await Promise.all([
      db.coupon.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.coupon.count({ where }),
    ]);

    return NextResponse.json({
      coupons: serializeDecimal(coupons),
      total,
    });
  } catch (error) {
    console.error('[ADMIN_COUPONS_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch coupons' },
      { status: 500 }
    );
  }
}

// ─── POST: Create new coupon ───
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  try {
    const body = await request.json();

    // Validate and normalize the coupon code before uniqueness checks.
    if (typeof body.code !== 'string' || !/^[A-Z0-9_-]{3,40}$/i.test(body.code.trim())) {
      return NextResponse.json(
        { error: 'Coupon code must contain 3-40 letters, numbers, underscores, or hyphens', code: 'INVALID_COUPON_CODE' },
        { status: 400 }
      );
    }
    body.code = body.code.trim().toUpperCase();

    if (body.value === undefined || body.value === null) {
      return NextResponse.json(
        { error: 'Coupon value is required' },
        { status: 400 }
      );
    }

    // Check if code already exists
    const existing = await db.coupon.findUnique({ where: { code: body.code } });
    if (existing) {
      return NextResponse.json(
        { error: 'Coupon code already exists' },
        { status: 409 }
      );
    }

    const value = Number(body.value);
    const minOrder = Number(body.minOrder ?? 0);
    const perUserLimit = Number(body.perUserLimit ?? 1);
    const maxDiscount = body.maxDiscount == null ? null : Number(body.maxDiscount);
    const usageLimit = body.usageLimit == null ? null : Number(body.usageLimit);
    if (!Number.isFinite(value) || value <= 0 ||
        !Number.isFinite(minOrder) || minOrder < 0 ||
        (maxDiscount !== null && (!Number.isFinite(maxDiscount) || maxDiscount < 0)) ||
        (usageLimit !== null && (!Number.isSafeInteger(usageLimit) || usageLimit < 1)) ||
        !Number.isSafeInteger(perUserLimit) || perUserLimit < 1) {
      return NextResponse.json(
        { error: 'Coupon value, minimum order, or per-user limit is invalid', code: 'INVALID_COUPON_VALUE' },
        { status: 400 }
      );
    }

    const startsAt = body.startsAt ? new Date(body.startsAt) : new Date();
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(expiresAt.getTime()) || expiresAt <= startsAt) {
      return NextResponse.json(
        { error: 'Coupon date range is invalid', code: 'INVALID_COUPON_DATES' },
        { status: 400 }
      );
    }

    const actorId = await getAdminActorId(request);
    const coupon = await db.$transaction(async (tx) => {
      const created = await tx.coupon.create({
        data: {
          code: body.code.toUpperCase(),
          descriptionAr: body.descriptionAr || null,
          descriptionEn: body.descriptionEn || null,
          type: body.type || 'percentage',
          value,
          minOrder,
          maxDiscount,
          usageLimit,
          usageCount: 0,
          perUserLimit,
          startsAt,
          expiresAt,
          isActive: body.isActive ?? true,
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'CREATE_COUPON',
          entity: 'Coupon',
          entityId: created.id,
          details: `Created coupon: ${created.code}`,
        },
      });

      return created;
    });

    return NextResponse.json(serializeDecimal(coupon), { status: 201 });
  } catch (error) {
    console.error('[ADMIN_COUPONS_POST]', error);
    return NextResponse.json(
      { error: 'Failed to create coupon' },
      { status: 500 }
    );
  }
}

// ─── PATCH: Update coupon ───
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  try {
    const body = await request.json();
    const { id, ...fields } = body;

    if (!id) {
      return NextResponse.json(
        { error: 'Coupon ID is required' },
        { status: 400 }
      );
    }

    // Check coupon exists
    const existing = await db.coupon.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json(
        { error: 'Coupon not found' },
        { status: 404 }
      );
    }

    // Build update data
    const updateData: Record<string, unknown> = {};
    const allowedFields = [
      'code', 'descriptionAr', 'descriptionEn', 'type', 'value',
      'minOrder', 'maxDiscount', 'usageLimit',
      'perUserLimit', 'isActive',
    ];

    for (const field of allowedFields) {
      if (fields[field] !== undefined) {
        updateData[field] = fields[field];
      }
    }

    if (fields.value !== undefined) {
      const value = Number(fields.value);
      if (!Number.isFinite(value) || value <= 0) {
        return NextResponse.json(
          { error: 'Coupon value must be a finite positive number', code: 'INVALID_COUPON_VALUE' },
          { status: 400 }
        );
      }
      updateData.value = value;
    }
    for (const field of ['minOrder', 'maxDiscount'] as const) {
      if (fields[field] !== undefined && fields[field] !== null) {
        const value = Number(fields[field]);
        if (!Number.isFinite(value) || value < 0) {
          return NextResponse.json(
            { error: `${field} must be a finite non-negative number`, code: 'INVALID_COUPON_VALUE' },
            { status: 400 }
          );
        }
        updateData[field] = value;
      }
    }
    if (fields.perUserLimit !== undefined) {
      const value = Number(fields.perUserLimit);
      if (!Number.isSafeInteger(value) || value < 1) {
        return NextResponse.json(
          { error: 'perUserLimit must be a positive integer', code: 'INVALID_COUPON_VALUE' },
          { status: 400 }
        );
      }
      updateData.perUserLimit = value;
    }
    if (fields.usageLimit !== undefined && fields.usageLimit !== null) {
      const value = Number(fields.usageLimit);
      if (!Number.isSafeInteger(value) || value < 1) {
        return NextResponse.json(
          { error: 'usageLimit must be a positive integer', code: 'INVALID_COUPON_VALUE' },
          { status: 400 }
        );
      }
      updateData.usageLimit = value;
    }

    // Handle date fields
    if (fields.startsAt !== undefined) {
      const date = new Date(fields.startsAt);
      if (Number.isNaN(date.getTime())) {
        return NextResponse.json({ error: 'Invalid startsAt date', code: 'INVALID_COUPON_DATES' }, { status: 400 });
      }
      updateData.startsAt = date;
    }
    if (fields.expiresAt !== undefined) {
      const date = new Date(fields.expiresAt);
      if (Number.isNaN(date.getTime())) {
        return NextResponse.json({ error: 'Invalid expiresAt date', code: 'INVALID_COUPON_DATES' }, { status: 400 });
      }
      updateData.expiresAt = date;
    }

    // Validate and normalize coupon codes when changed.
    if (updateData.code !== undefined) {
      if (typeof updateData.code !== 'string' || !/^[A-Z0-9_-]{3,40}$/i.test(updateData.code.trim())) {
        return NextResponse.json(
          { error: 'Coupon code must contain 3-40 letters, numbers, underscores, or hyphens', code: 'INVALID_COUPON_CODE' },
          { status: 400 }
        );
      }
      updateData.code = updateData.code.trim().toUpperCase();
    }

    if (Object.keys(updateData).length === 0) {
      return NextResponse.json({ error: 'No supported coupon fields were provided', code: 'EMPTY_COUPON_UPDATE' }, { status: 400 });
    }
    const effectiveStartsAt = (updateData.startsAt as Date | undefined) ?? existing.startsAt;
    const effectiveExpiresAt = (updateData.expiresAt as Date | undefined) ?? existing.expiresAt;
    if (effectiveExpiresAt <= effectiveStartsAt) {
      return NextResponse.json({ error: 'Coupon expiry must be after its start date', code: 'INVALID_COUPON_DATES' }, { status: 400 });
    }

    const actorId = await getAdminActorId(request);
    const coupon = await db.$transaction(async (tx) => {
      const updated = await tx.coupon.update({ where: { id }, data: updateData });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'UPDATE_COUPON',
          entity: 'Coupon',
          entityId: id,
          details: `Updated coupon fields: ${Object.keys(updateData).join(', ')}`,
        },
      });
      return updated;
    });

    return NextResponse.json(serializeDecimal(coupon));
  } catch (error) {
    console.error('[ADMIN_COUPONS_PATCH]', error);
    return NextResponse.json(
      { error: 'Failed to update coupon' },
      { status: 500 }
    );
  }
}

// ─── DELETE: Delete coupon ───
export async function DELETE(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  try {
    const body = await request.json();
    const { id } = body;

    if (!id) {
      return NextResponse.json(
        { error: 'Coupon ID is required' },
        { status: 400 }
      );
    }

    // Check coupon exists
    const existing = await db.coupon.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json(
        { error: 'Coupon not found' },
        { status: 404 }
      );
    }

    const actorId = await getAdminActorId(request);
    await db.$transaction(async (tx) => {
      await tx.coupon.update({ where: { id }, data: { isActive: false } });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'DEACTIVATE_COUPON',
          entity: 'Coupon',
          entityId: id,
          details: `Deactivated coupon: ${existing.code}`,
        },
      });
    });

    return NextResponse.json({ success: true, message: 'Coupon deactivated; historical references preserved' });
  } catch (error) {
    console.error('[ADMIN_COUPONS_DELETE]', error);
    return NextResponse.json(
      { error: 'Failed to delete coupon' },
      { status: 500 }
    );
  }
}
