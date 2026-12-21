import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;
  try {
    const { searchParams } = request.nextUrl;

    // Parse query params
    const page = Math.max(1, Number(searchParams.get('page')) || 1);
    const limit = Math.min(100, Math.max(1, Number(searchParams.get('limit')) || 10));
    const search = searchParams.get('search')?.trim() || undefined;
    const role = searchParams.get('role')?.trim() || undefined;

    // Build where clause
    const where: any = {};

    if (role) {
      where.role = role;
    }

    if (search) {
      where.OR = [
        { name: { contains: search } },
        { phone: { contains: search } },
        { email: { contains: search } },
      ];
    }

    // Fetch paginated users with order count
    const [users, total] = await Promise.all([
      db.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          loyaltyTier: true,
          loyaltyPoints: true,
          walletBalance: true,
          isActive: true,
          createdAt: true,
          _count: {
            select: { orders: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.user.count({ where }),
    ]);

    // Fetch summary counts by role
    const [totalCustomers, totalAdmins, totalVendors, totalDrivers] =
      await Promise.all([
        db.user.count({ where: { role: 'customer' } }),
        db.user.count({ where: { role: 'admin' } }),
        db.user.count({ where: { role: 'vendor' } }),
        db.user.count({ where: { role: 'driver' } }),
      ]);

    const totalPages = Math.ceil(total / limit);

    // Serialize Decimal fields before returning
    const serializedUsers = serializeDecimal(users);

    return NextResponse.json({
      users: serializedUsers,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      summary: {
        totalCustomers,
        totalAdmins,
        totalVendors,
        totalDrivers,
      },
    });
  } catch (error) {
    console.error('[ADMIN_USERS_API]', error);
    return NextResponse.json(
      { error: 'Failed to fetch users' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/users — Update a user
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { id, name, email, isActive, role, loyaltyTier } = body;

    if (typeof id !== 'string' || !id.trim()) {
      return NextResponse.json(
        { error: 'User ID is required' },
        { status: 400 }
      );
    }

    // Wallet balances are derived from wallet transactions. Reject direct
    // balance writes instead of bypassing the financial ledger.
    if (body.walletBalance !== undefined) {
      return NextResponse.json(
        { error: 'Wallet balances cannot be edited directly', code: 'WALLET_BALANCE_DERIVED' },
        { status: 400 }
      );
    }

    const validRoles = ['customer', 'admin', 'vendor', 'driver'];
    const validLoyaltyTiers = ['bronze', 'silver', 'gold', 'platinum'];
    if (role !== undefined && (typeof role !== 'string' || !validRoles.includes(role))) {
      return NextResponse.json(
        { error: 'Invalid user role', code: 'INVALID_USER_ROLE' },
        { status: 400 }
      );
    }
    if (loyaltyTier !== undefined && (typeof loyaltyTier !== 'string' || !validLoyaltyTiers.includes(loyaltyTier))) {
      return NextResponse.json(
        { error: 'Invalid loyalty tier', code: 'INVALID_LOYALTY_TIER' },
        { status: 400 }
      );
    }
    if (isActive !== undefined && typeof isActive !== 'boolean') {
      return NextResponse.json(
        { error: 'isActive must be a boolean', code: 'INVALID_IS_ACTIVE' },
        { status: 400 }
      );
    }
    if (name !== undefined && name !== null && typeof name !== 'string') {
      return NextResponse.json(
        { error: 'Name must be a string or null', code: 'INVALID_NAME' },
        { status: 400 }
      );
    }
    if (email !== undefined && email !== null && (typeof email !== 'string' || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email))) {
      return NextResponse.json(
        { error: 'A valid email address is required', code: 'INVALID_EMAIL' },
        { status: 400 }
      );
    }

    // Build update data — only include fields that are provided.
    const data: Record<string, unknown> = {};
    if (name !== undefined) data.name = name;
    if (email !== undefined) data.email = email;
    if (isActive !== undefined) data.isActive = isActive;
    if (role !== undefined) data.role = role;
    if (loyaltyTier !== undefined) data.loyaltyTier = loyaltyTier;

    if (Object.keys(data).length === 0) {
      return NextResponse.json(
        { error: 'No supported user fields were provided', code: 'EMPTY_USER_UPDATE' },
        { status: 400 }
      );
    }

    const actorId = await getAdminActorId(request);
    const user = await db.$transaction(async (tx) => {
      const updatedUser = await tx.user.update({
        where: { id },
        data,
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          loyaltyTier: true,
          loyaltyPoints: true,
          walletBalance: true,
          isActive: true,
          createdAt: true,
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'UPDATE_USER',
          entity: 'User',
          entityId: id,
          details: `Updated user fields: ${Object.keys(data).join(', ')}`,
        },
      });

      return updatedUser;
    });

    return NextResponse.json({ user: serializeDecimal(user) });
  } catch (error) {
    console.error('[ADMIN_USERS_PATCH]', error);
    return NextResponse.json(
      { error: 'Failed to update user' },
      { status: 500 }
    );
  }
}
