import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// GET /api/admin/categories — List all categories (including inactive)
// Query params:
//   all=true — include inactive
//   parentId=<id> — get subcategories of a specific parent
//   parentsOnly=true — get only parent categories (parentId = null)
//   tree=true — include children for each parent
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const includeInactive = searchParams.get('all') === 'true';
    const parentId = searchParams.get('parentId');
    const parentsOnly = searchParams.get('parentsOnly') === 'true';
    const tree = searchParams.get('tree') === 'true';

    const where: Record<string, unknown> = includeInactive ? {} : { isActive: true };

    // Filter by parentId if specified
    if (parentId) {
      where.parentId = parentId;
    } else if (parentsOnly) {
      where.parentId = null;
    }

    const categories = await db.category.findMany({
      where,
      orderBy: { sortOrder: 'asc' },
      include: {
        _count: {
          select: {
            products: {
              where: { isActive: true },
            },
            children: true,
          },
        },
        ...(tree ? {
          children: {
            orderBy: { sortOrder: 'asc' },
            include: {
              _count: {
                select: {
                  products: {
                    where: { isActive: true },
                  },
                },
              },
            },
          },
        } : {}),
        parent: {
          select: { id: true, nameAr: true, nameEn: true, slug: true, icon: true },
        },
      },
    });

    const transformed = categories.map((cat) => {
      const { _count, ...rest } = cat;
      const result: Record<string, unknown> = {
        ...rest,
        productCount: _count.products,
        childrenCount: _count.children,
      };
      if ('children' in cat && Array.isArray((cat as Record<string, unknown>).children)) {
        result.children = ((cat as Record<string, unknown>).children as Array<Record<string, unknown>>).map((child: Record<string, unknown>) => {
          const childCount = (child as { _count?: { products?: number } })._count;
          const { _count: _, ...childRest } = child as { _count?: unknown };
          return { ...childRest, productCount: childCount?.products ?? 0 };
        });
      }
      return result;
    });

    return NextResponse.json({ categories: serializeDecimal(transformed) });
  } catch (error) {
    console.error('Error fetching categories:', error);
    return NextResponse.json(
      { error: 'Failed to fetch categories' },
      { status: 500 }
    );
  }
}

// POST /api/admin/categories — Create a new category (or subcategory)
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const {
      nameAr,
      nameEn,
      slug,
      description,
      icon,
      image,
      sortOrder,
      phase,
      attributes,
      isActive,
      parentId,
    } = body;

    if (!nameAr || !nameEn || !slug) {
      return NextResponse.json(
        { error: 'nameAr, nameEn, and slug are required' },
        { status: 400 }
      );
    }

    // If parentId provided, validate it exists
    if (parentId) {
      const parentExists = await db.category.findUnique({ where: { id: parentId } });
      if (!parentExists) {
        return NextResponse.json(
          { error: 'Parent category not found' },
          { status: 400 }
        );
      }
    }

    // Check for duplicate slug
    const existing = await db.category.findUnique({ where: { slug } });
    if (existing) {
      return NextResponse.json(
        { error: 'Category slug already exists' },
        { status: 409 }
      );
    }

    if (typeof nameAr !== 'string' || !nameAr.trim() ||
        typeof nameEn !== 'string' || !nameEn.trim() ||
        typeof slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      return NextResponse.json({ error: 'Category names and a valid slug are required', code: 'INVALID_CATEGORY' }, { status: 400 });
    }
    if (sortOrder !== undefined && (!Number.isSafeInteger(sortOrder) || sortOrder < 0)) {
      return NextResponse.json({ error: 'sortOrder must be a non-negative integer', code: 'INVALID_SORT_ORDER' }, { status: 400 });
    }
    if (isActive !== undefined && typeof isActive !== 'boolean') {
      return NextResponse.json({ error: 'isActive must be a boolean', code: 'INVALID_IS_ACTIVE' }, { status: 400 });
    }

    const actorId = await getAdminActorId(request);
    const category = await db.$transaction(async (tx) => {
      const created = await tx.category.create({
        data: {
          nameAr: nameAr.trim(),
          nameEn: nameEn.trim(),
          slug,
          description: description || null,
          icon: icon || null,
          image: image || null,
          sortOrder: sortOrder ?? 0,
          phase: phase || 'ACTIVE_MVP',
          attributes: attributes || null,
          isActive: isActive ?? true,
          parentId: parentId || null,
        },
        include: {
          parent: {
            select: { id: true, nameAr: true, nameEn: true, slug: true, icon: true },
          },
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'CREATE_CATEGORY',
          entity: 'Category',
          entityId: created.id,
          details: `Created category: ${created.slug}`,
        },
      });
      return created;
    });

    return NextResponse.json(
      { category: serializeDecimal(category) },
      { status: 201 }
    );
  } catch (error) {
    console.error('Error creating category:', error);
    return NextResponse.json(
      { error: 'Failed to create category' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/categories — Update a category
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { id, ...data } = body;

    if (!id) {
      return NextResponse.json(
        { error: 'Category ID is required' },
        { status: 400 }
      );
    }

    // If changing parentId, prevent making a category its own parent or creating circular refs
    if (data.parentId !== undefined) {
      // Setting parentId to null (making it a parent) is always ok
      if (data.parentId !== null) {
        // Prevent setting self as parent
        if (data.parentId === id) {
          return NextResponse.json(
            { error: 'A category cannot be its own parent' },
            { status: 400 }
          );
        }
        // Prevent circular reference — check if the new parent is a descendant
        const isCircular = await checkCircularRef(id, data.parentId);
        if (isCircular) {
          return NextResponse.json(
            { error: 'Circular reference detected — cannot set a descendant as parent' },
            { status: 400 }
          );
        }
      }
    }

    // Check slug uniqueness if changing
    if (data.slug) {
      const existing = await db.category.findFirst({
        where: { slug: data.slug, NOT: { id } },
      });
      if (existing) {
        return NextResponse.json(
          { error: 'Category slug already exists' },
          { status: 409 }
        );
      }
    }

    const allowedFields = ['nameAr', 'nameEn', 'slug', 'description', 'icon', 'image', 'sortOrder', 'phase', 'attributes', 'isActive', 'parentId'];
    const updateData: Record<string, unknown> = {};
    for (const field of allowedFields) {
      if (data[field] !== undefined) updateData[field] = data[field];
    }
    if (Object.keys(updateData).length === 0) {
      return NextResponse.json({ error: 'No supported category fields were provided', code: 'EMPTY_CATEGORY_UPDATE' }, { status: 400 });
    }
    if (updateData.nameAr !== undefined && (typeof updateData.nameAr !== 'string' || !updateData.nameAr.trim())) {
      return NextResponse.json({ error: 'nameAr must be a non-empty string', code: 'INVALID_CATEGORY_NAME' }, { status: 400 });
    }
    if (updateData.nameEn !== undefined && (typeof updateData.nameEn !== 'string' || !updateData.nameEn.trim())) {
      return NextResponse.json({ error: 'nameEn must be a non-empty string', code: 'INVALID_CATEGORY_NAME' }, { status: 400 });
    }
    if (updateData.slug !== undefined && (typeof updateData.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(updateData.slug)))) {
      return NextResponse.json({ error: 'Invalid category slug', code: 'INVALID_CATEGORY_SLUG' }, { status: 400 });
    }
    if (updateData.sortOrder !== undefined && (!Number.isSafeInteger(Number(updateData.sortOrder)) || Number(updateData.sortOrder) < 0)) {
      return NextResponse.json({ error: 'sortOrder must be a non-negative integer', code: 'INVALID_SORT_ORDER' }, { status: 400 });
    }
    if (updateData.isActive !== undefined && typeof updateData.isActive !== 'boolean') {
      return NextResponse.json({ error: 'isActive must be a boolean', code: 'INVALID_IS_ACTIVE' }, { status: 400 });
    }
    if (updateData.parentId !== undefined && updateData.parentId !== null) {
      if (typeof updateData.parentId !== 'string' || updateData.parentId === id) {
        return NextResponse.json({ error: 'Invalid parent category', code: 'INVALID_CATEGORY_PARENT' }, { status: 400 });
      }
      const parent = await db.category.findUnique({ where: { id: updateData.parentId } });
      if (!parent || await checkCircularRef(id, updateData.parentId)) {
        return NextResponse.json({ error: 'Invalid or circular parent category', code: 'INVALID_CATEGORY_PARENT' }, { status: 400 });
      }
    }

    const actorId = await getAdminActorId(request);
    const category = await db.$transaction(async (tx) => {
      const updated = await tx.category.update({
        where: { id },
        data: updateData,
        include: {
          parent: {
            select: { id: true, nameAr: true, nameEn: true, slug: true, icon: true },
          },
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'UPDATE_CATEGORY',
          entity: 'Category',
          entityId: id,
          details: `Updated category fields: ${Object.keys(updateData).join(', ')}`,
        },
      });
      return updated;
    });

    return NextResponse.json({ category: serializeDecimal(category) });
  } catch (error) {
    console.error('Error updating category:', error);
    return NextResponse.json(
      { error: 'Failed to update category' },
      { status: 500 }
    );
  }
}

// DELETE /api/admin/categories — Delete a category
// Query params:
//   id — category ID to delete
//   reassignTo — category ID to reassign products to (optional)
export async function DELETE(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const reassignTo = searchParams.get('reassignTo');

    if (!id) {
      return NextResponse.json(
        { error: 'Category ID is required' },
        { status: 400 }
      );
    }

    if (reassignTo === id) {
      return NextResponse.json({ error: 'A category cannot be reassigned to itself' }, { status: 400 });
    }
    if (reassignTo) {
      const targetExists = await db.category.findUnique({ where: { id: reassignTo } });
      if (!targetExists) {
        return NextResponse.json({ error: 'Reassignment target category not found' }, { status: 400 });
      }
    }

    const actorId = await getAdminActorId(request);
    const result = await db.$transaction(async (tx) => {
      const children = await tx.category.updateMany({
        where: { parentId: id },
        data: { parentId: null },
      });
      const products = reassignTo
        ? await tx.product.updateMany({ where: { categoryId: id }, data: { categoryId: reassignTo } })
        : { count: 0 };
      const category = await tx.category.update({
        where: { id },
        data: { isActive: false },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'DEACTIVATE_CATEGORY',
          entity: 'Category',
          entityId: id,
          details: `Deactivated category; reassigned products: ${products.count}; detached children: ${children.count}`,
        },
      });
      return { category, reassignedProducts: products.count, detachedChildren: children.count };
    });

    return NextResponse.json({
      category: serializeDecimal(result.category),
      softDeleted: true,
      reassignedProducts: result.reassignedProducts,
      detachedChildren: result.detachedChildren,
    });
  } catch (error) {
    console.error('Error deleting category:', error);
    return NextResponse.json(
      { error: 'Failed to delete category' },
      { status: 500 }
    );
  }
}

// Helper: Check circular reference — does `potentialAncestorId` descend from `categoryId`?
async function checkCircularRef(categoryId: string, potentialAncestorId: string): Promise<boolean> {
  let currentId: string | null = potentialAncestorId;
  const visited = new Set<string>();

  while (currentId) {
    if (currentId === categoryId) return true;
    if (visited.has(currentId)) return false; // avoid infinite loop
    visited.add(currentId);

    const cat = await db.category.findUnique({
      where: { id: currentId },
      select: { parentId: true },
    });
    currentId = cat?.parentId ?? null;
  }

  return false;
}
