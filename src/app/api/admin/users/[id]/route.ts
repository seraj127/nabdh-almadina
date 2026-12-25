import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin, getSessionUser } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── Validation constants ───
const VALID_ROLES = ['customer', 'admin', 'vendor', 'driver'] as const;
const VALID_LOYALTY_TIERS = ['bronze', 'silver', 'gold', 'platinum'] as const;
const VALID_WALLET_TYPES = ['deposit', 'withdrawal', 'adjustment'] as const;
const VALID_LOYALTY_TYPES = ['earn', 'redeem', 'expire', 'bonus'] as const;

/**
 * T5-F12: an adjustment lost its in-transaction CAS race (balance/points
 * changed concurrently). Surfaced as an actionable 409, never a silent
 * overwrite of the concurrent movement.
 */
class AdjustmentConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdjustmentConflictError';
  }
}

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

    const body = await request.json();
    // SEC-05: هوية المشرف من الجلسة الموثّقة فقط — لا يُثق بترويسة x-user-id.
    const adminId = (await getSessionUser(request))?.userId;

    // ── Wallet Adjustment ──
    if (body.walletAdjustment) {
      const { type, amount, description } = body.walletAdjustment;

      if (!type || !VALID_WALLET_TYPES.includes(type)) {
        return NextResponse.json(
          { error: `Invalid wallet adjustment type. Must be one of: ${VALID_WALLET_TYPES.join(', ')}` },
          { status: 400 }
        );
      }

      if (typeof amount !== 'number' || amount <= 0) {
        return NextResponse.json(
          { error: 'Amount must be a positive number' },
          { status: 400 }
        );
      }

      // T5-F12: the balance check below is the fast UX path only; the
      // AUTHORITATIVE guard is the in-transaction CAS below. The old code
      // SET an absolute balance computed from a read taken OUTSIDE the
      // transaction — any concurrent wallet movement was silently
      // overwritten (lost update). Debit/credit arithmetic now happens on
      // the row itself.
      if (
        type === 'withdrawal' &&
        Number(existingUser.walletBalance) < amount
      ) {
        return NextResponse.json(
          { error: 'Insufficient wallet balance for withdrawal' },
          { status: 400 }
        );
      }

      const updatedUser = await db.$transaction(async (tx) => {
        if (type === 'withdrawal') {
          // CAS: the withdrawal only lands if the CURRENT balance covers it.
          const withdrawn = await tx.user.updateMany({
            where: { id, walletBalance: { gte: amount } },
            data: { walletBalance: { decrement: amount } },
          });
          if (withdrawn.count !== 1) {
            throw new AdjustmentConflictError(
              'Insufficient wallet balance for withdrawal (changed concurrently) — retry'
            );
          }
        } else {
          await tx.user.update({
            where: { id },
            data: { walletBalance: { increment: amount } },
          });
        }
        const user = await tx.user.findUniqueOrThrow({ where: { id } });

        await tx.walletTransaction.create({
          data: {
            userId: id,
            type,
            amount: type === 'withdrawal' ? -amount : amount,
            currency: 'LYD',
            description: description || `Admin ${type} of ${amount} LYD`,
            status: 'completed',
          },
        });

        await tx.auditLog.create({
          data: {
            userId: adminId,
            action: 'WALLET_ADJUSTMENT',
            entity: 'User',
            entityId: id,
            details: JSON.stringify({ type, amount, description, balanceAfter: Number(user.walletBalance) }),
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
    if (body.loyaltyAdjustment) {
      const { type, points, description } = body.loyaltyAdjustment;

      if (!type || !VALID_LOYALTY_TYPES.includes(type)) {
        return NextResponse.json(
          { error: `Invalid loyalty adjustment type. Must be one of: ${VALID_LOYALTY_TYPES.join(', ')}` },
          { status: 400 }
        );
      }

      if (typeof points !== 'number' || points <= 0) {
        return NextResponse.json(
          { error: 'Points must be a positive number' },
          { status: 400 }
        );
      }

      // Calculate new points (UX fast path — the authoritative guard is the
      // in-transaction CAS below, mirroring the T5-F12 wallet fix)
      let newPoints = existingUser.loyaltyPoints;
      if (type === 'earn' || type === 'bonus') {
        newPoints += points;
      } else if (type === 'redeem' || type === 'expire') {
        if (newPoints < points) {
          return NextResponse.json(
            { error: 'Insufficient loyalty points' },
            { status: 400 }
          );
        }
        newPoints -= points;
      }

      const updatedUser = await db.$transaction(async (tx) => {
        if (type === 'redeem' || type === 'expire') {
          // CAS: the deduction only lands if the CURRENT points cover it.
          const deducted = await tx.user.updateMany({
            where: { id, loyaltyPoints: { gte: points } },
            data: { loyaltyPoints: { decrement: points } },
          });
          if (deducted.count !== 1) {
            throw new AdjustmentConflictError(
              'Insufficient loyalty points (changed concurrently) — retry'
            );
          }
        } else {
          await tx.user.update({
            where: { id },
            data: { loyaltyPoints: { increment: points } },
          });
        }
        const user = await tx.user.findUniqueOrThrow({ where: { id } });

        await tx.loyaltyTransaction.create({
          data: {
            userId: id,
            type,
            points: type === 'redeem' || type === 'expire' ? -points : points,
            description: description || `Admin ${type} of ${points} points`,
          },
        });

        await tx.auditLog.create({
          data: {
            userId: adminId,
            action: 'LOYALTY_ADJUSTMENT',
            entity: 'User',
            entityId: id,
            details: JSON.stringify({ type, points, description, pointsAfter: Number(user.loyaltyPoints) }),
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
    const { name, email, role, loyaltyTier, isActive } = body;
    const updateData: Record<string, unknown> = {};
    const changes: string[] = [];

    if (name !== undefined) {
      updateData.name = name;
      changes.push(`name: ${name}`);
    }
    if (email !== undefined) {
      updateData.email = email;
      changes.push(`email: ${email}`);
    }
    if (role !== undefined) {
      if (!VALID_ROLES.includes(role)) {
        return NextResponse.json(
          { error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}` },
          { status: 400 }
        );
      }
      updateData.role = role;
      changes.push(`role: ${role}`);
    }
    if (loyaltyTier !== undefined) {
      if (!VALID_LOYALTY_TIERS.includes(loyaltyTier)) {
        return NextResponse.json(
          { error: `Invalid loyalty tier. Must be one of: ${VALID_LOYALTY_TIERS.join(', ')}` },
          { status: 400 }
        );
      }
      updateData.loyaltyTier = loyaltyTier;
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
    if (error instanceof AdjustmentConflictError) {
      // T5-F12: the balance/points changed concurrently — the CAS refused
      // the adjustment; nothing was applied.
      return NextResponse.json({ error: error.message }, { status: 409 });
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

    // SEC-05: هوية المشرف من الجلسة الموثّقة فقط — لا يُثق بترويسة x-user-id.
    const adminId = (await getSessionUser(request))?.userId;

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
