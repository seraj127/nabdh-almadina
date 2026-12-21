import { db } from '@/lib/db'
import { NextRequest, NextResponse } from 'next/server'
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils'

export const dynamic = "force-dynamic";

// GET /api/admin/products/[id] - Get single product
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { id } = await params

    const product = await db.product.findUnique({
      where: { id },
      include: {
        category: {
          select: { id: true, nameAr: true, nameEn: true, slug: true },
        },
        orderItems: {
          select: { id: true, quantity: true, price: true, total: true },
          take: 20,
        },
      },
    })

    if (!product) {
      return NextResponse.json(
        { error: 'المنتج غير موجود' },
        { status: 404 }
      )
    }

    return NextResponse.json(product)
  } catch (error) {
    console.error('[ADMIN_PRODUCT_GET]', error)
    return NextResponse.json(
      { error: 'فشل في تحميل المنتج' },
      { status: 500 }
    )
  }
}

// PUT /api/admin/products/[id] - Update product
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { id } = await params
    const body = await request.json()

    // Check product exists
    const existing = await db.product.findUnique({ where: { id } })
    if (!existing) {
      return NextResponse.json(
        { error: 'المنتج غير موجود' },
        { status: 404 }
      )
    }

    // Stock changes must use the inventory endpoint so compare-and-set,
    // movement history, and audit safeguards cannot be bypassed.
    if (body.stock !== undefined) {
      return NextResponse.json(
        { error: 'Stock must be changed through inventory management', code: 'INVENTORY_ADJUSTMENT_REQUIRED' },
        { status: 400 }
      )
    }

    if (body.price !== undefined) {
      const price = Number(body.price)
      if (!Number.isFinite(price) || price < 0) {
        return NextResponse.json(
          { error: 'Price must be a finite non-negative number', code: 'INVALID_PRODUCT_PRICE' },
          { status: 400 }
        )
      }
    }
    for (const field of ['comparePrice', 'costPrice'] as const) {
      if (body[field] !== undefined && body[field] !== null && body[field] !== '') {
        const value = Number(body[field])
        if (!Number.isFinite(value) || value < 0) {
          return NextResponse.json(
            { error: `${field} must be a finite non-negative number`, code: 'INVALID_PRODUCT_PRICE' },
            { status: 400 }
          )
        }
      }
    }

    // If SKU is being changed, check uniqueness
    if (body.sku && body.sku !== existing.sku) {
      const skuTaken = await db.product.findUnique({ where: { sku: body.sku } })
      if (skuTaken) {
        return NextResponse.json(
          { error: 'رمز المنتج (SKU) مستخدم بالفعل' },
          { status: 400 }
        )
      }
    }

    // If categoryId is being changed, verify it exists
    if (body.categoryId && body.categoryId !== existing.categoryId) {
      const category = await db.category.findUnique({ where: { id: body.categoryId } })
      if (!category) {
        return NextResponse.json(
          { error: 'الفئة غير موجودة' },
          { status: 404 }
        )
      }
    }

    const updateData: Record<string, unknown> = {}

    // Only update fields that are provided
    if (body.nameAr !== undefined) updateData.nameAr = body.nameAr
    if (body.nameEn !== undefined) updateData.nameEn = body.nameEn
    if (body.descriptionAr !== undefined) updateData.descriptionAr = body.descriptionAr
    if (body.descriptionEn !== undefined) updateData.descriptionEn = body.descriptionEn
    if (body.price !== undefined) updateData.price = parseFloat(body.price)
    if (body.comparePrice !== undefined) updateData.comparePrice = body.comparePrice ? parseFloat(body.comparePrice) : null
    if (body.costPrice !== undefined) updateData.costPrice = body.costPrice ? parseFloat(body.costPrice) : null
    if (body.categoryId !== undefined) updateData.categoryId = body.categoryId
    if (body.images !== undefined) updateData.images = typeof body.images === 'string' ? body.images : JSON.stringify(body.images)
    if (body.mainImage !== undefined) updateData.mainImage = body.mainImage
    if (body.sku !== undefined) updateData.sku = body.sku
    if (body.badges !== undefined) updateData.badges = typeof body.badges === 'string' ? body.badges : JSON.stringify(body.badges)
    if (body.isActive !== undefined) updateData.isActive = body.isActive
    if (body.isFeatured !== undefined) updateData.isFeatured = body.isFeatured

    if (Object.keys(updateData).length === 0) {
      return NextResponse.json(
        { error: 'No supported product fields were provided', code: 'EMPTY_PRODUCT_UPDATE' },
        { status: 400 }
      )
    }

    const actorId = await getAdminActorId(request)
    const product = await db.$transaction(async (tx) => {
      const updatedProduct = await tx.product.update({
        where: { id },
        data: updateData,
        include: {
          category: {
            select: { id: true, nameAr: true, nameEn: true },
          },
        },
      })

      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'UPDATE_PRODUCT',
          entity: 'Product',
          entityId: id,
          details: `Updated product fields: ${Object.keys(updateData).join(', ')}`,
        },
      })

      return updatedProduct
    })

    return NextResponse.json(product)
  } catch (error) {
    console.error('[ADMIN_PRODUCT_PUT]', error)
    return NextResponse.json(
      { error: 'فشل في تحديث المنتج' },
      { status: 500 }
    )
  }
}

// DELETE /api/admin/products/[id] - Soft delete product
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { id } = await params

    const existing = await db.product.findUnique({ where: { id } })
    if (!existing) {
      return NextResponse.json(
        { error: 'المنتج غير موجود' },
        { status: 404 }
      )
    }

    const actorId = await getAdminActorId(request)
    const product = await db.$transaction(async (tx) => {
      const deactivatedProduct = await tx.product.update({
        where: { id },
        data: { isActive: false },
      })

      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'DEACTIVATE_PRODUCT',
          entity: 'Product',
          entityId: id,
          details: `Deactivated product: ${existing.nameEn}`,
        },
      })

      return deactivatedProduct
    })

    return NextResponse.json({
      message: 'تم حذف المنتج بنجاح',
      product,
    })
  } catch (error) {
    console.error('[ADMIN_PRODUCT_DELETE]', error)
    return NextResponse.json(
      { error: 'فشل في حذف المنتج' },
      { status: 500 }
    )
  }
}
