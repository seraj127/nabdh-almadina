import { db } from '@/lib/db'
import { NextRequest, NextResponse } from 'next/server'
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils'

export const dynamic = "force-dynamic";

// GET /api/admin/categories/[id] - Get single category
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { id } = await params

    const category = await db.category.findUnique({
      where: { id },
      include: {
        _count: {
          select: { products: true },
        },
        products: {
          where: { isActive: true },
          take: 20,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            nameAr: true,
            nameEn: true,
            price: true,
            mainImage: true,
            stock: true,
            isActive: true,
          },
        },
      },
    })

    if (!category) {
      return NextResponse.json(
        { error: 'الفئة غير موجودة' },
        { status: 404 }
      )
    }

    const formatted = {
      ...category,
      productCount: category._count.products,
      _count: undefined,
    }

    return NextResponse.json(formatted)
  } catch (error) {
    console.error('[ADMIN_CATEGORY_GET]', error)
    return NextResponse.json(
      { error: 'فشل في تحميل الفئة' },
      { status: 500 }
    )
  }
}

// PUT /api/admin/categories/[id] - Update category
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { id } = await params
    const body = await request.json()

    const existing = await db.category.findUnique({ where: { id } })
    if (!existing) {
      return NextResponse.json(
        { error: 'الفئة غير موجودة' },
        { status: 404 }
      )
    }

    // If slug is being changed, check uniqueness
    if (body.slug && body.slug !== existing.slug) {
      const slugTaken = await db.category.findUnique({ where: { slug: body.slug } })
      if (slugTaken) {
        return NextResponse.json(
          { error: 'رابط الفئة (slug) مستخدم بالفعل' },
          { status: 400 }
        )
      }
    }

    const updateData: Record<string, unknown> = {}

    if (body.nameAr !== undefined) updateData.nameAr = body.nameAr
    if (body.nameEn !== undefined) updateData.nameEn = body.nameEn
    if (body.slug !== undefined) updateData.slug = body.slug
    if (body.description !== undefined) updateData.description = body.description
    if (body.icon !== undefined) updateData.icon = body.icon
    if (body.image !== undefined) updateData.image = body.image
    if (body.sortOrder !== undefined) updateData.sortOrder = body.sortOrder
    if (body.isActive !== undefined) updateData.isActive = body.isActive

    if (Object.keys(updateData).length === 0) {
      return NextResponse.json({ error: 'No supported category fields were provided', code: 'EMPTY_CATEGORY_UPDATE' }, { status: 400 })
    }
    if (updateData.nameAr !== undefined && (typeof updateData.nameAr !== 'string' || !updateData.nameAr.trim())) {
      return NextResponse.json({ error: 'Invalid Arabic category name', code: 'INVALID_CATEGORY_NAME' }, { status: 400 })
    }
    if (updateData.nameEn !== undefined && (typeof updateData.nameEn !== 'string' || !updateData.nameEn.trim())) {
      return NextResponse.json({ error: 'Invalid English category name', code: 'INVALID_CATEGORY_NAME' }, { status: 400 })
    }
    if (updateData.slug !== undefined && (typeof updateData.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(updateData.slug)))) {
      return NextResponse.json({ error: 'Invalid category slug', code: 'INVALID_CATEGORY_SLUG' }, { status: 400 })
    }
    if (updateData.sortOrder !== undefined && (!Number.isSafeInteger(Number(updateData.sortOrder)) || Number(updateData.sortOrder) < 0)) {
      return NextResponse.json({ error: 'Invalid sort order', code: 'INVALID_SORT_ORDER' }, { status: 400 })
    }
    if (updateData.isActive !== undefined && typeof updateData.isActive !== 'boolean') {
      return NextResponse.json({ error: 'isActive must be a boolean', code: 'INVALID_IS_ACTIVE' }, { status: 400 })
    }
    const actorId = await getAdminActorId(request)
    const category = await db.$transaction(async (tx) => {
      const updated = await tx.category.update({
        where: { id },
        data: updateData,
        include: { _count: { select: { products: true } } },
      })
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'UPDATE_CATEGORY',
          entity: 'Category',
          entityId: id,
          details: `Updated category fields: ${Object.keys(updateData).join(', ')}`,
        },
      })
      return updated
    })

    const formatted = {
      ...category,
      productCount: category._count.products,
      _count: undefined,
    }

    return NextResponse.json(formatted)
  } catch (error) {
    console.error('[ADMIN_CATEGORY_PUT]', error)
    return NextResponse.json(
      { error: 'فشل في تحديث الفئة' },
      { status: 500 }
    )
  }
}

// DELETE /api/admin/categories/[id] - Soft delete category
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { id } = await params

    const existing = await db.category.findUnique({
      where: { id },
      include: {
        _count: {
          select: { products: true },
        },
      },
    })

    if (!existing) {
      return NextResponse.json(
        { error: 'الفئة غير موجودة' },
        { status: 404 }
      )
    }

    const activeProducts = await db.product.count({
      where: { categoryId: id, isActive: true },
    })

    if (activeProducts > 0) {
      return NextResponse.json(
        { error: `لا يمكن حذف الفئة لأنها تحتوي على ${activeProducts} منتج نشط` },
        { status: 400 }
      )
    }

    const actorId = await getAdminActorId(request)
    const category = await db.$transaction(async (tx) => {
      const updated = await tx.category.update({ where: { id }, data: { isActive: false } })
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'DEACTIVATE_CATEGORY',
          entity: 'Category',
          entityId: id,
          details: `Deactivated category: ${existing.slug}`,
        },
      })
      return updated
    })

    return NextResponse.json({
      message: 'تم حذف الفئة بنجاح',
      category,
    })
  } catch (error) {
    console.error('[ADMIN_CATEGORY_DELETE]', error)
    return NextResponse.json(
      { error: 'فشل في حذف الفئة' },
      { status: 500 }
    )
  }
}
