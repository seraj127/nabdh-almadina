import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

const VALID_VENDOR_TYPES = ['RETAILER', 'BRAND_OFFICIAL', 'LOCAL_ARTISAN', 'SERVICE_PROVIDER'];

// ─── GET: Get single vendor with full details ───
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { id } = await params;

    const vendor = await db.vendor.findUnique({
      where: { id },
      include: {
        products: {
          select: {
            id: true,
            nameAr: true,
            nameEn: true,
            price: true,
            mainImage: true,
            isActive: true,
            stock: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
        payouts: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
      },
    });

    if (!vendor) {
      return NextResponse.json(
        { error: 'Vendor not found' },
        { status: 404 }
      );
    }

    // Get product count
    const productCount = await db.product.count({
      where: { vendorId: id },
    });

    // Get total sales value (sum of order items for this vendor's products)
    const totalSalesResult = await db.orderItem.aggregate({
      _sum: { total: true },
      where: {
        product: { vendorId: id },
        order: { status: { in: ['confirmed', 'processing', 'shipped', 'delivered'] } },
      },
    });

    return NextResponse.json(
      serializeDecimal({
        vendor,
        productCount,
        totalSalesValue: totalSalesResult._sum.total || 0,
      })
    );
  } catch (error) {
    console.error('[ADMIN_VENDORS_GET_ID]', error);
    return NextResponse.json(
      { error: 'Failed to fetch vendor' },
      { status: 500 }
    );
  }
}

// ─── PATCH: Update a vendor (ID from URL) ───
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { id } = await params;
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Request body must be an object', code: 'INVALID_BODY' }, { status: 400 });
    }
    const { nameAr, nameEn, type, commission, phone, email, logo, descriptionAr, descriptionEn, bankInfo, isActive, isVerified } = body as Record<string, unknown>;

    // Validate all supplied values before constructing a database update.
    const stringFields: Array<[string, unknown, number, boolean]> = [
      ['nameAr', nameAr, 200, true],
      ['nameEn', nameEn, 200, true],
      ['phone', phone, 40, false],
      ['email', email, 254, false],
      ['logo', logo, 2048, false],
      ['descriptionAr', descriptionAr, 2000, false],
      ['descriptionEn', descriptionEn, 2000, false],
      ['bankInfo', bankInfo, 5000, false],
    ];
    for (const [field, value, maxLength, required] of stringFields) {
      if (value === undefined || (value === null && !required)) continue;
      if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
        return NextResponse.json({ error: `${field} must be a non-empty string of at most ${maxLength} characters`, code: 'INVALID_VENDOR_FIELD' }, { status: 400 });
      }
    }
    if (email !== undefined && email !== null && !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email as string)) {
      return NextResponse.json({ error: 'Invalid email address', code: 'INVALID_VENDOR_EMAIL' }, { status: 400 });
    }
    if (isActive !== undefined && typeof isActive !== 'boolean') {
      return NextResponse.json({ error: 'isActive must be a boolean', code: 'INVALID_VENDOR_FIELD' }, { status: 400 });
    }
    if (isVerified !== undefined && typeof isVerified !== 'boolean') {
      return NextResponse.json({ error: 'isVerified must be a boolean', code: 'INVALID_VENDOR_FIELD' }, { status: 400 });
    }
    if (commission !== undefined && (typeof commission !== 'number' || !Number.isFinite(commission) || commission < 0 || commission > 100)) {
      return NextResponse.json({ error: 'Commission must be a finite number between 0 and 100', code: 'INVALID_VENDOR_COMMISSION' }, { status: 400 });
    }
    if (type !== undefined && (typeof type !== 'string' || !VALID_VENDOR_TYPES.includes(type))) {
      return NextResponse.json({ error: `Invalid vendor type. Must be one of: ${VALID_VENDOR_TYPES.join(', ')}`, code: 'INVALID_VENDOR_TYPE' }, { status: 400 });
    }

    // Validate vendor exists
    const existingVendor = await db.vendor.findUnique({ where: { id } });
    if (!existingVendor) {
      return NextResponse.json(
        { error: 'Vendor not found' },
        { status: 404 }
      );
    }

    // Build update data
    const updateData: Record<string, unknown> = {};

    if (nameAr !== undefined) updateData.nameAr = (nameAr as string).trim();
    if (nameEn !== undefined) updateData.nameEn = (nameEn as string).trim();
    if (phone !== undefined) updateData.phone = phone === null ? null : (phone as string).trim();
    if (email !== undefined) updateData.email = email === null ? null : (email as string).trim().toLowerCase();
    if (logo !== undefined) updateData.logo = logo === null ? null : (logo as string).trim();
    if (descriptionAr !== undefined) updateData.descriptionAr = descriptionAr === null ? null : (descriptionAr as string).trim();
    if (descriptionEn !== undefined) updateData.descriptionEn = descriptionEn === null ? null : (descriptionEn as string).trim();
    if (bankInfo !== undefined) updateData.bankInfo = bankInfo === null ? null : (bankInfo as string).trim();
    if (isActive !== undefined) updateData.isActive = isActive;
    if (isVerified !== undefined) updateData.isVerified = isVerified;

    if (type !== undefined) updateData.type = type;

    if (commission !== undefined) updateData.commission = commission;

    if (Object.keys(updateData).length === 0) {
      return NextResponse.json({ error: 'No fields to update', code: 'EMPTY_UPDATE' }, { status: 400 });
    }

    // Check if isVerified is being set to true for the first time
    if (isVerified === true && !existingVendor.isVerified) {
      console.log(`[VENDOR_VERIFY] Vendor ${id} (${existingVendor.nameAr}) has been verified for the first time. Notification should be triggered.`);
    }

    // Update vendor and record its audit event atomically.
    const actorId = await getAdminActorId(request);
    const changedFields = Object.keys(updateData).join(', ');
    const updatedVendor = await db.$transaction(async (tx) => {
      const vendor = await tx.vendor.update({
        where: { id },
        data: updateData,
      });

      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'UPDATE_VENDOR',
          entity: 'Vendor',
          entityId: id,
          details: `Updated vendor fields: ${changedFields}`,
        },
      });

      return vendor;
    });

    return NextResponse.json(
      serializeDecimal({ vendor: updatedVendor })
    );
  } catch (error) {
    console.error('[ADMIN_VENDORS_PATCH_ID]', error);
    return NextResponse.json(
      { error: 'Failed to update vendor' },
      { status: 500 }
    );
  }
}
