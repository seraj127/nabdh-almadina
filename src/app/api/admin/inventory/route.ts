import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

const VALID_TYPES = ['in', 'out', 'adjustment', 'return'] as const;

class InventoryOperationError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'InventoryOperationError';
  }
}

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

    if (type) {
      where.type = type;
    }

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

// ─── POST: Create an inventory movement ───
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { productId, type, quantity, reference, note } = body;

    if (typeof productId !== 'string' || productId.trim().length === 0) {
      return NextResponse.json(
        { error: 'Product ID is required', code: 'PRODUCT_ID_REQUIRED' },
        { status: 400 }
      );
    }

    if (type === 'reservation' || type === 'release') {
      return NextResponse.json(
        { error: 'Manual stock reservations and releases are not supported', code: 'MANUAL_RESERVATION_DISABLED' },
        { status: 400 }
      );
    }

    if (typeof type !== 'string' || !VALID_TYPES.includes(type as (typeof VALID_TYPES)[number])) {
      return NextResponse.json(
        { error: `Invalid type. Must be one of: ${VALID_TYPES.join(', ')}` },
        { status: 400 }
      );
    }

    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      return NextResponse.json(
        { error: 'Quantity must be a positive integer', code: 'INVALID_QUANTITY' },
        { status: 400 }
      );
    }

    const actorId = await getAdminActorId(request);

    const result = await db.$transaction(async (tx) => {
      const currentProduct = await tx.product.findUnique({
        where: { id: productId },
        select: { id: true, nameAr: true, nameEn: true, sku: true, stock: true, reservedStock: true, price: true },
      });

      if (!currentProduct) {
        throw new InventoryOperationError('Product not found', 404, 'PRODUCT_NOT_FOUND');
      }

      // Stock available to take out excludes quantities already reserved for
      // customer orders. The snapshot fields make the update a compare-and-set:
      // if another operation changes either value, this write cannot proceed.
      if (type === 'out' && currentProduct.stock - currentProduct.reservedStock < quantity) {
        throw new InventoryOperationError(
          'Insufficient available stock for this operation',
          409,
          'INSUFFICIENT_STOCK'
        );
      }

      const stockUpdate = await tx.product.updateMany({
        where: type === 'out'
          ? {
              id: productId,
              stock: currentProduct.stock,
              reservedStock: currentProduct.reservedStock,
            }
          : { id: productId },
        data: {
          stock: type === 'out'
            ? { decrement: quantity }
            : { increment: quantity },
        },
      });

      if (stockUpdate.count !== 1) {
        throw new InventoryOperationError(
          'Inventory changed during this operation; refresh and try again',
          409,
          'INVENTORY_STOCK_CONFLICT'
        );
      }

      const product = await tx.product.findUnique({
        where: { id: productId },
        select: { id: true, nameAr: true, nameEn: true, sku: true, stock: true, price: true },
      });

      if (!product) {
        throw new InventoryOperationError('Product not found', 404, 'PRODUCT_NOT_FOUND');
      }

      const movement = await tx.inventoryMovement.create({
        data: {
          productId,
          type,
          quantity,
          reference: typeof reference === 'string' ? reference : null,
          note: typeof note === 'string' ? note : null,
          createdBy: actorId,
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

      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'CREATE',
          entity: 'InventoryMovement',
          entityId: movement.id,
          details: `Inventory ${type}: ${quantity} units for product ${product.nameAr} (${product.sku})`,
        },
      });

      return movement;
    });

    return NextResponse.json(serializeDecimal(result), { status: 201 });
  } catch (error) {
    if (error instanceof InventoryOperationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }

    console.error('[ADMIN_INVENTORY_POST]', error);
    return NextResponse.json(
      { error: 'Failed to create inventory movement' },
      { status: 500 }
    );
  }
}
