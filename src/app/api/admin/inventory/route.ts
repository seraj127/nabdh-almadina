import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin, getSessionUser } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── Phase 1 / INV guardrails ─────────────────────────────
// • MANUAL movement types are restricted to in / out / adjustment / return.
//   `reservation` and `release` are SYSTEM-ONLY lifecycle movements,
//   created exclusively by order creation/cancellation flows — creating
//   them by hand is prohibited (owner constraint 6).
// • Quantity must be a positive INTEGER (no fractions, no negatives).
// • `out` is rejected when it exceeds available stock (stock - reservedStock)
//   — errors are surfaced, never hidden with Math.max clamping.
// • Every mutation runs in one transaction and writes an AuditLog with the
//   VERIFIED session identity (never the x-user-id header).
const MANUAL_TYPES = ['in', 'out', 'adjustment', 'return'];
// Historical records keep the full type vocabulary — GET/filtering is
// unchanged and never deletes or hides historical rows.
const VALID_TYPES = ['in', 'out', 'reservation', 'release', 'adjustment', 'return'];

// ─── GET: List inventory movements with stats ───
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const type = searchParams.get('type') || '';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '15', 10)));
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};

    // Filter by movement type
    if (type) {
      where.type = type;
    }

    // Search by product name or SKU
    if (search) {
      where.product = {
        OR: [
          { nameAr: { contains: search } },
          { nameEn: { contains: search } },
          { sku: { contains: search } },
        ],
      };
    }

    const [movements, total] = await Promise.all([
      db.inventoryMovement.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
        include: {
          product: {
            select: {
              id: true,
              nameAr: true,
              nameEn: true,
              sku: true,
              stock: true,
              price: true,
              mainImage: true,
            },
          },
        },
      }),
      db.inventoryMovement.count({ where }),
    ]);

    // Summary stats
    const [
      totalProducts,
      lowStockCount,
      outOfStockCount,
      movementsToday,
      totalStockValue,
    ] = await Promise.all([
      db.product.count({ where: { isActive: true } }),
      db.product.count({ where: { stock: { lte: 5, gt: 0 }, isActive: true } }),
      db.product.count({ where: { stock: 0, isActive: true } }),
      db.inventoryMovement.count({
        where: {
          createdAt: {
            gte: new Date(new Date().setHours(0, 0, 0, 0)),
          },
        },
      }),
      db.product.aggregate({
        _sum: { price: true },
        where: { isActive: true },
      }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return NextResponse.json(
      serializeDecimal({
        movements,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1,
        },
        summary: {
          totalProducts,
          lowStockCount,
          outOfStockCount,
          movementsToday,
          totalStockValue: totalStockValue._sum.price || 0,
        },
      })
    );
  } catch (error) {
    console.error('[ADMIN_INVENTORY_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch inventory' },
      { status: 500 }
    );
  }
}

// ─── POST: Create inventory movement ───
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  // Verified identity for the movement + audit log — never x-user-id.
  const sessionUser = await getSessionUser(request);
  const actorId = sessionUser?.userId ?? null;

  try {
    const body = await request.json();
    const { productId, type, quantity, reference, note } = body;

    // Validate required fields
    if (!productId) {
      return NextResponse.json(
        { error: 'Product ID is required' },
        { status: 400 }
      );
    }

    if (!type || !VALID_TYPES.includes(type)) {
      return NextResponse.json(
        { error: `Invalid type. Must be one of: ${VALID_TYPES.join(', ')}` },
        { status: 400 }
      );
    }

    // reservation/release are system-only — manual creation prohibited.
    if ((type === 'reservation' || type === 'release')) {
      return NextResponse.json(
        {
          error:
            'reservation و release حركات نظامية تُنشأ عبر دورة حياة الطلب فقط — لا يمكن إنشاؤها يدوياً',
        },
        { status: 400 }
      );
    }

    if (!MANUAL_TYPES.includes(type)) {
      return NextResponse.json(
        { error: `Invalid manual type. Must be one of: ${MANUAL_TYPES.join(', ')}` },
        { status: 400 }
      );
    }

    // Quantity: strictly a positive integer (no fractions, no negatives).
    if (
      typeof quantity !== 'number' ||
      !Number.isInteger(quantity) ||
      quantity <= 0
    ) {
      return NextResponse.json(
        { error: 'Quantity must be a positive integer' },
        { status: 400 }
      );
    }

    // Verify product exists (with reservation state for availability check)
    const product = await db.product.findUnique({ where: { id: productId } });
    if (!product) {
      return NextResponse.json(
        { error: 'Product not found' },
        { status: 404 }
      );
    }

    // `out` may never exceed the AVAILABLE stock (stock - reservedStock).
    // Rejected loudly — never silently clamped.
    if (type === 'out') {
      const available = product.stock - product.reservedStock;
      if (quantity > available) {
        return NextResponse.json(
          {
            error: `Insufficient available stock for ${product.nameAr}. Available: ${available}, Requested: ${quantity}`,
          },
          { status: 400 }
        );
      }
    }

    // Create movement and update product stock in a transaction
    const result = await db.$transaction(async (tx) => {
      // Re-read inside the transaction for the guarded updates.
      const fresh = await tx.product.findUniqueOrThrow({ where: { id: productId } });

      let stockChange = 0;
      switch (type) {
        case 'in':
        case 'return':
        case 'adjustment':
          stockChange = quantity; // positive adjustment only
          break;
        case 'out':
          stockChange = -quantity;
          break;
      }

      // Guarded, conditional stock update — no Math.max clamping. For `out`,
      // the availability condition is re-checked atomically here; a race
      // that consumed the stock in between rolls the whole thing back.
      if (type === 'out') {
        const updated = await tx.product.updateMany({
          where: { id: productId, stock: { gte: quantity + fresh.reservedStock } },
          data: { stock: { decrement: quantity } },
        });
        if (updated.count !== 1) {
          throw new Error('STOCK_CONFLICT');
        }
      } else {
        // T5-F14/S6: atomic increment instead of SET-from-read — two
        // concurrent additions both land; neither silently erases the other
        // (lost update). `adjustment` may carry a negative stockChange,
        // which decrement/increment handles identically.
        await tx.product.update({
          where: { id: productId },
          data: { stock: { increment: stockChange } },
        });
      }

      // reservedStock is NEVER touched by manual movements (system-only).

      const movement = await tx.inventoryMovement.create({
        data: {
          productId,
          type,
          quantity,
          reference: reference || null,
          note: note || null,
          createdBy: actorId ?? undefined,
        },
        include: {
          product: {
            select: {
              id: true,
              nameAr: true,
              nameEn: true,
              sku: true,
              stock: true,
              price: true,
            },
          },
        },
      });

      return movement;
    });

    // Create audit log
    await db.auditLog.create({
      data: {
        userId: actorId,
        action: 'CREATE',
        entity: 'InventoryMovement',
        entityId: result.id,
        details: `Inventory ${type}: ${quantity} units for product ${product.nameAr} (${product.sku})`,
      },
    });

    return NextResponse.json(serializeDecimal(result), { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message === 'STOCK_CONFLICT') {
      return NextResponse.json(
        { error: 'Stock changed concurrently — reload and retry' },
        { status: 409 }
      );
    }
    console.error('[ADMIN_INVENTORY_POST]', error);
    return NextResponse.json(
      { error: 'Failed to create inventory movement' },
      { status: 500 }
    );
  }
}
