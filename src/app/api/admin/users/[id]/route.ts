import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── Validation constants ───
const VALID_ROLES = ['customer', 'admin', 'vendor', 'driver'] as const;
const VALID_LOYALTY_TIERS = ['bronze', 'silver', 'gold', 'platinum'] as const;
const VALID_WALLET_TYPES = ['deposit', 'withdrawal', 'adjustment'] as const;
const VALID_LOYALTY_TYPES = ['earn', 'redeem', 'expire', 'bonus'] as const;

// ─── GET: Single user with full details ───
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;

    const { id } = await params;

    const user = await db.user.findUnique({
      where: { id },
      select: {
        id: true,
        phone: true,
        name: true,
        email: true,
        avatar: true,
        role: true,
        loyaltyTier: true,
        loyaltyPoints: true,
        walletBalance: true,
        language: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            orders: true,
            addresses: true,
          },
        },
      },
    });

    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    // Fetch recent wallet transactions (latest 10)
    const recentWalletTransactions = await db.walletTransaction.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    // Fetch recent loyalty transactions (latest 10)
    const recentLoyaltyTransactions = await db.loyaltyTransaction.findMany({
      where: { userId: id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    // Fetch recent orders summary (latest 5)
    const recentOrders = await db.order.findMany({
      where: { userId: id },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        total: true,
        currency: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    return NextResponse.json(
      serializeDecimal({
        user,
        recentWalletTransactions,
        recentLoyaltyTransactions,
        recentOrders,
      })
    );
  } catch (error) {
    console.error('[ADMIN_USERS_GET_ID]', error);
    return NextResponse.json(
      { error: 'Failed to fetch user' },
      { status: 500 }
    );
  }
}

// ─── PATCH: Update user (ID from URL params) ───
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;

    const { id } = await params;

    // Verify user exists
    const existingUser = await db.user.findUnique({ where: { id } });
    if (!existingUser) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Request body must be an object', code: 'INVALID_BODY' }, { status: 400 });
    }
    const payload = body as Record<string, unknown>;
    const hasWalletAdjustment = Object.prototype.hasOwnProperty.call(payload, 'walletAdjustment');
    const hasLoyaltyAdjustment = Object.prototype.hasOwnProperty.call(payload, 'loyaltyAdjustment');
    const hasProfileFields = ['name', 'email', 'role', 'loyaltyTier', 'isActive'].some((key) => Object.prototype.hasOwnProperty.call(payload, key));
    if (Number(hasWalletAdjustment) + Number(hasLoyaltyAdjustment) + Number(hasProfileFields) !== 1) {
      return NextResponse.json({ error: 'Provide exactly one user update operation', code: 'AMBIGUOUS_USER_UPDATE' }, { status: 400 });
    }
    if (hasWalletAdjustment && (!payload.walletAdjustment || typeof payload.walletAdjustment !== 'object' || Array.isArray(payload.walletAdjustment))) {
      return NextResponse.json({ error: 'walletAdjustment must be an object', code: 'INVALID_WALLET_ADJUSTMENT' }, { status: 400 });
    }
    if (hasLoyaltyAdjustment && (!payload.loyaltyAdjustment || typeof payload.loyaltyAdjustment !== 'object' || Array.isArray(payload.loyaltyAdjustment))) {
      return NextResponse.json({ error: 'loyaltyAdjustment must be an object', code: 'INVALID_LOYALTY_ADJUSTMENT' }, { status: 400 });
    }
    const adminId = await getAdminActorId(request);

    // ── Wallet Adjustment ──
    if (hasWalletAdjustment) {
      const { type, amount, description } = payload.walletAdjustment as Record<string, unknown>;

      if (typeof type !== 'string' || !VALID_WALLET_TYPES.includes(type as typeof VALID_WALLET_TYPES[number])) {
        return NextResponse.json(
          { error: `Invalid wallet adjustment type. Must be one of: ${VALID_WALLET_TYPES.join(', ')}` },
          { status: 400 }
        );
      }

      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
        return NextResponse.json(
          { error: 'Amount must be a positive number' },
          { status: 400 }
        );
      }

      const walletType = type as typeof VALID_WALLET_TYPES[number];
      if (description !== undefined && (typeof description !== 'string' || description.length > 500)) {
        return NextResponse.json({ error: 'description must be a string of at most 500 characters' }, { status: 400 });
      }

      // Calculate new balance
      let newBalance = Number(existingUser.walletBalance);
      if (walletType === 'deposit' || walletType === 'adjustment') {
        newBalance += amount;
      } else if (walletType === 'withdrawal') {
        if (newBalance < amount) {
          return NextResponse.json(
            { error: 'Insufficient wallet balance for withdrawal' },
            { status: 400 }
          );
        }
        newBalance -= amount;
      }

      const updatedUser = await db.$transaction(async (tx) => {
        // Compare-and-set the balance snapshot so concurrent adjustments
        // cannot overwrite one another or bypass the withdrawal check.
        const balanceChange = await tx.user.updateMany({
          where: { id, walletBalance: existingUser.walletBalance },
          data: {
            walletBalance: walletType === 'withdrawal'
              ? { decrement: amount }
              : { increment: amount },
          },
        });
        if (balanceChange.count !== 1) {
          throw new Error('WALLET_BALANCE_CONFLICT');
        }

        const user = await tx.user.findUnique({ where: { id } });
        if (!user) throw new Error('WALLET_USER_NOT_FOUND');

        await tx.walletTransaction.create({
          data: {
            userId: id,
            type: walletType,
            amount: walletType === 'withdrawal' ? -amount : amount,
            currency: 'LYD',
            description: typeof description === 'string' && description.trim() ? description.trim() : `Admin ${walletType} of ${amount} LYD`,
            status: 'completed',
          },
        });

        await tx.auditLog.create({
          data: {
            userId: adminId,
            action: 'WALLET_ADJUSTMENT',
            entity: 'User',
            entityId: id,
            details: JSON.stringify({ type: walletType, amount, description, newBalance: Number(user.walletBalance) }),
          },
        });

        return user;
      });

      return NextResponse.json(
        serializeDecimal({
          user: updatedUser,
          message: 'Wallet adjusted successfully',
        })
      );
    }

    // ── Loyalty Points Adjustment ──
    if (hasLoyaltyAdjustment) {
      const { type, points, description } = payload.loyaltyAdjustment as Record<string, unknown>;

      if (typeof type !== 'string' || !VALID_LOYALTY_TYPES.includes(type as typeof VALID_LOYALTY_TYPES[number])) {
        return NextResponse.json(
          { error: `Invalid loyalty adjustment type. Must be one of: ${VALID_LOYALTY_TYPES.join(', ')}` },
          { status: 400 }
        );
      }

      if (typeof points !== 'number' || !Number.isSafeInteger(points) || points <= 0 || points > 2_147_483_647) {
        return NextResponse.json(
          { error: 'Points must be a positive integer within the supported range' },
          { status: 400 }
        );
      }

      const loyaltyType = type as typeof VALID_LOYALTY_TYPES[number];
      if (description !== undefined && (typeof description !== 'string' || description.length > 500)) {
        return NextResponse.json({ error: 'description must be a string of at most 500 characters' }, { status: 400 });
      }
      const isDeduction = loyaltyType === 'redeem' || loyaltyType === 'expire';
      if (!isDeduction && existingUser.loyaltyPoints > 2_147_483_647 - points) {
        return NextResponse.json(
          { error: 'The resulting loyalty point balance exceeds the supported limit' },
          { status: 400 }
        );
      }
      if (isDeduction && existingUser.loyaltyPoints < points) {
        return NextResponse.json(
          { error: 'Insufficient loyalty points' },
          { status: 400 }
        );
      }

      const updatedUser = await db.$transaction(async (tx) => {
        // Compare-and-set the snapshot to prevent concurrent earn/redeem
        // requests from overwriting each other's loyalty point balances.
        const balanceChange = await tx.user.updateMany({
          where: {
            id,
            loyaltyPoints: isDeduction
              ? { equals: existingUser.loyaltyPoints, gte: points }
              : existingUser.loyaltyPoints,
          },
          data: {
            loyaltyPoints: isDeduction ? { decrement: points } : { increment: points },
          },
        });
        if (balanceChange.count !== 1) {
          throw new Error('LOYALTY_POINTS_CONFLICT');
        }

        const user = await tx.user.findUnique({ where: { id } });
        if (!user) throw new Error('LOYALTY_USER_NOT_FOUND');

        await tx.loyaltyTransaction.create({
          data: {
            userId: id,
            type: loyaltyType,
            points: isDeduction ? -points : points,
            description: typeof description === 'string' && description.trim() ? description.trim() : `Admin ${loyaltyType} of ${points} points`,
          },
        });

        await tx.auditLog.create({
          data: {
            userId: adminId,
            action: 'LOYALTY_ADJUSTMENT',
            entity: 'User',
            entityId: id,
            details: JSON.stringify({ type: loyaltyType, points, description, newPoints: user.loyaltyPoints }),
          },
        });

        return user;
      });

      return NextResponse.json(
        serializeDecimal({
          user: updatedUser,
          message: 'Loyalty points adjusted successfully',
        })
      );
    }

    // ── Profile Update ──
    const { name, email, role, loyaltyTier, isActive } = payload;
    const updateData: Record<string, unknown> = {};
    const changes: string[] = [];

    if (name !== undefined) {
      if (name !== null && (typeof name !== 'string' || !name.trim() || name.length > 200)) {
        return NextResponse.json({ error: 'name must be null or a non-empty string of at most 200 characters', code: 'INVALID_USER_NAME' }, { status: 400 });
      }
      updateData.name = name === null ? null : (name as string).trim();
      changes.push('name');
    }
    if (email !== undefined) {
      if (email !== null && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) {
        return NextResponse.json({ error: 'email must be null or a valid email address', code: 'INVALID_USER_EMAIL' }, { status: 400 });
      }
      updateData.email = email === null ? null : (email as string).trim().toLowerCase();
      changes.push('email');
    }
    if (role !== undefined) {
      if (typeof role !== 'string' || !VALID_ROLES.includes(role as typeof VALID_ROLES[number])) {
        return NextResponse.json(
          { error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}` },
          { status: 400 }
        );
      }
      updateData.role = role as typeof VALID_ROLES[number];
      changes.push(`role: ${role}`);
    }
    if (loyaltyTier !== undefined) {
      if (typeof loyaltyTier !== 'string' || !VALID_LOYALTY_TIERS.includes(loyaltyTier as typeof VALID_LOYALTY_TIERS[number])) {
        return NextResponse.json(
          { error: `Invalid loyalty tier. Must be one of: ${VALID_LOYALTY_TIERS.join(', ')}` },
          { status: 400 }
        );
      }
      updateData.loyaltyTier = loyaltyTier as typeof VALID_LOYALTY_TIERS[number];
      changes.push(`loyaltyTier: ${loyaltyTier}`);
    }
    if (isActive !== undefined) {
      if (typeof isActive !== 'boolean') {
        return NextResponse.json(
          { error: 'isActive must be a boolean' },
          { status: 400 }
        );
      }
      updateData.isActive = isActive;
      changes.push(`isActive: ${isActive}`);
    }

    if (Object.keys(updateData).length === 0) {
      return NextResponse.json(
        { error: 'No fields to update provided' },
        { status: 400 }
      );
    }

    const updatedUser = await db.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id },
        data: updateData,
      });

      await tx.auditLog.create({
        data: {
          userId: adminId,
          action: 'USER_UPDATE',
          entity: 'User',
          entityId: id,
          details: JSON.stringify({ changes }),
        },
      });

      return user;
    });

    return NextResponse.json(
      serializeDecimal({
        user: updatedUser,
        message: 'User updated successfully',
      })
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'WALLET_BALANCE_CONFLICT') {
      return NextResponse.json(
        { error: 'تغير رصيد المحفظة أثناء العملية؛ أعد المحاولة بعد تحديث البيانات.', code: 'WALLET_BALANCE_CONFLICT' },
        { status: 409 }
      );
    }
    if (error instanceof Error && error.message === 'LOYALTY_POINTS_CONFLICT') {
      return NextResponse.json(
        { error: 'تغير رصيد نقاط الولاء أثناء العملية؛ حدّث البيانات وحاول مجدداً.', code: 'LOYALTY_POINTS_CONFLICT' },
        { status: 409 }
      );
    }
    console.error('[ADMIN_USERS_PATCH_ID]', error);
    return NextResponse.json(
      { error: 'Failed to update user' },
      { status: 500 }
    );
  }
}

// ─── DELETE: Soft-delete (deactivate) a user ───
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;

    const { id } = await params;

    const existingUser = await db.user.findUnique({ where: { id } });
    if (!existingUser) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    if (!existingUser.isActive) {
      return NextResponse.json(
        { error: 'User is already deactivated' },
        { status: 400 }
      );
    }

    const adminId = (await getAdminActorId(request));

    await db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { isActive: false },
      });

      await tx.auditLog.create({
        data: {
          userId: adminId,
          action: 'USER_DEACTIVATE',
          entity: 'User',
          entityId: id,
          details: JSON.stringify({ previousStatus: existingUser.isActive }),
        },
      });
    });

    return NextResponse.json(
      serializeDecimal({
        success: true,
        message: 'User deactivated successfully',
      })
    );
  } catch (error) {
    console.error('[ADMIN_USERS_DELETE_ID]', error);
    return NextResponse.json(
      { error: 'Failed to deactivate user' },
      { status: 500 }
    );
  }
}
