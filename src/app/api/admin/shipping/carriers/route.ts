import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── GET: List all shipping carriers ────────────────────────────
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const type = searchParams.get('type') || '';
    const active = searchParams.get('active');

    const where: Record<string, unknown> = {};
    if (type) where.type = type;
    if (active !== null && active !== '') where.isActive = active === 'true';

    const carriers = await db.shippingCarrier.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { shipments: true } },
      },
    });

    // Stats
    const [totalCarriers, activeCarriers, integratedCarriers, totalShipments] = await Promise.all([
      db.shippingCarrier.count(),
      db.shippingCarrier.count({ where: { isActive: true } }),
      db.shippingCarrier.count({ where: { isIntegrated: true } }),
      db.shipment.count(),
    ]);

    return NextResponse.json({
      carriers: serializeDecimal(carriers.map(({ apiKey: _apiKey, apiSecret: _apiSecret, ...carrier }) => carrier)),
      summary: {
        totalCarriers,
        activeCarriers,
        integratedCarriers,
        totalShipments,
      },
    });
  } catch (error) {
    console.error('[CARRIERS_GET]', error);
    return NextResponse.json({ error: 'Failed to fetch carriers' }, { status: 500 });
  }
}

// ─── POST: Create a new shipping carrier ────────────────────────
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const {
      nameAr, nameEn, code, type, phone, email, website, logo,
      apiEndpoint, apiKey, apiSecret, webhookUrl, trackingUrl,
      coverageAreas, maxWeight, pricePerKg, basePrice,
      codFee, codFixedFee, estimatedDays,
      isIntegrated, integrationType, notes,
    } = body;

    if (!nameAr || !nameEn || !code) {
      return NextResponse.json(
        { error: 'nameAr, nameEn, and code are required' },
        { status: 400 }
      );
    }

    // Check unique code
    const existing = await db.shippingCarrier.findUnique({ where: { code } });
    if (existing) {
      return NextResponse.json(
        { error: 'Carrier code already exists' },
        { status: 409 }
      );
    }

    const numericFields = { maxWeight: maxWeight ?? 30, pricePerKg: pricePerKg ?? 1.5, basePrice: basePrice ?? 5, codFee: codFee ?? 0, codFixedFee: codFixedFee ?? 0 };
    if (Object.values(numericFields).some((value) => !Number.isFinite(Number(value)) || Number(value) < 0)) {
      return NextResponse.json({ error: 'Carrier pricing and weight values must be finite and non-negative', code: 'INVALID_CARRIER_VALUES' }, { status: 400 });
    }
    const actorId = await getAdminActorId(request);
    const carrier = await db.$transaction(async (tx) => {
      const created = await tx.shippingCarrier.create({
        data: {
          nameAr,
          nameEn,
          code,
          type: type || 'national',
          phone: phone || null,
          email: email || null,
          website: website || null,
          logo: logo || null,
          apiEndpoint: apiEndpoint || null,
          apiKey: apiKey || null,
          apiSecret: apiSecret || null,
          webhookUrl: webhookUrl || null,
          trackingUrl: trackingUrl || null,
          coverageAreas: coverageAreas ? (coverageAreas as any) : undefined,
          maxWeight: Number(numericFields.maxWeight),
          pricePerKg: Number(numericFields.pricePerKg),
          basePrice: Number(numericFields.basePrice),
          codFee: Number(numericFields.codFee),
          codFixedFee: Number(numericFields.codFixedFee),
          estimatedDays: estimatedDays ?? 3,
          isIntegrated: isIntegrated ?? false,
          integrationType: integrationType || 'manual',
          notes: notes || null,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'CREATE_SHIPPING_CARRIER',
          entity: 'ShippingCarrier',
          entityId: created.id,
          details: `Created shipping carrier: ${created.code}`,
        },
      });
      return created;
    });

    const { apiKey: _apiKey, apiSecret: _apiSecret, ...safeCarrier } = carrier;
    return NextResponse.json(serializeDecimal(safeCarrier), { status: 201 });
  } catch (error) {
    console.error('[CARRIERS_POST]', error);
    return NextResponse.json({ error: 'Failed to create carrier' }, { status: 500 });
  }
}

// ─── PATCH: Update a shipping carrier ───────────────────────────
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { id, ...updates } = body;

    if (!id) {
      return NextResponse.json({ error: 'Carrier ID is required' }, { status: 400 });
    }

    const existing = await db.shippingCarrier.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json({ error: 'Carrier not found' }, { status: 404 });
    }

    const allowedFields = [
      'nameAr', 'nameEn', 'code', 'type', 'phone', 'email', 'website', 'logo',
      'apiEndpoint', 'apiKey', 'apiSecret', 'webhookUrl', 'trackingUrl',
      'coverageAreas', 'maxWeight', 'pricePerKg', 'basePrice', 'codFee',
      'codFixedFee', 'estimatedDays', 'isIntegrated', 'integrationType', 'notes',
    ];
    const data: Record<string, unknown> = {};
    for (const field of allowedFields) {
      if (updates[field] !== undefined) data[field] = updates[field];
    }
    if (Object.keys(data).length === 0) {
      return NextResponse.json({ error: 'No supported carrier fields were provided', code: 'EMPTY_CARRIER_UPDATE' }, { status: 400 });
    }
    if (data.coverageAreas && Array.isArray(data.coverageAreas)) {
      data.coverageAreas = JSON.stringify(data.coverageAreas);
    }
    for (const field of ['maxWeight', 'pricePerKg', 'basePrice', 'codFee', 'codFixedFee'] as const) {
      if (data[field] !== undefined && (!Number.isFinite(Number(data[field])) || Number(data[field]) < 0)) {
        return NextResponse.json({ error: `${field} must be finite and non-negative`, code: 'INVALID_CARRIER_VALUES' }, { status: 400 });
      }
      if (data[field] !== undefined) data[field] = Number(data[field]);
    }

    const actorId = await getAdminActorId(request);
    const carrier = await db.$transaction(async (tx) => {
      const updated = await tx.shippingCarrier.update({ where: { id }, data });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'UPDATE_SHIPPING_CARRIER',
          entity: 'ShippingCarrier',
          entityId: id,
          details: `Updated carrier fields: ${Object.keys(data).filter((field) => !['apiKey', 'apiSecret'].includes(field)).join(', ')}`,
        },
      });
      return updated;
    });

    const { apiKey: _apiKey, apiSecret: _apiSecret, ...safeCarrier } = carrier;
    return NextResponse.json(serializeDecimal(safeCarrier));
  } catch (error) {
    console.error('[CARRIERS_PATCH]', error);
    return NextResponse.json({ error: 'Failed to update carrier' }, { status: 500 });
  }
}

// ─── DELETE: Remove a shipping carrier ──────────────────────────
export async function DELETE(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Carrier ID is required' }, { status: 400 });
    }

    const existing = await db.shippingCarrier.findUnique({ where: { id } });
    if (!existing) {
      return NextResponse.json({ error: 'Carrier not found' }, { status: 404 });
    }
    const activeShipments = await db.shipment.count({
      where: {
        carrierId: id,
        status: { in: ['created', 'picked_up', 'in_transit', 'out_for_delivery'] },
      },
    });
    if (activeShipments > 0) {
      return NextResponse.json({ error: 'Cannot deactivate carrier with active shipments', code: 'CARRIER_HAS_ACTIVE_SHIPMENTS' }, { status: 409 });
    }

    const actorId = await getAdminActorId(request);
    await db.$transaction(async (tx) => {
      await tx.shippingCarrier.update({ where: { id }, data: { isActive: false } });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'DEACTIVATE_SHIPPING_CARRIER',
          entity: 'ShippingCarrier',
          entityId: id,
          details: `Deactivated shipping carrier: ${existing.code}`,
        },
      });
    });
    return NextResponse.json({ success: true, deactivated: true });
  } catch (error) {
    console.error('[CARRIERS_DELETE]', error);
    return NextResponse.json({ error: 'Failed to delete carrier' }, { status: 500 });
  }
}
