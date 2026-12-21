import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// POST /api/admin/users/loyalty — Adjust user loyalty points
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { userId, points, type, description } = body;

    if (!userId || points === undefined || !type) {
      return NextResponse.json(
        { error: 'userId, points, and type are required' },
        { status: 400 }
      );
    }

    const validTypes = ['earn', 'redeem', 'expire', 'bonus'];
    if (!validTypes.includes(type)) {
      return NextResponse.json(
        { error: 'Invalid transaction type' },
        { status: 400 }
      );
    }

    if (typeof points !== 'number' || !Number.isSafeInteger(points) || points <= 0 || points > 2_147_483_647) {
      return NextResponse.json(
        { error: 'Points must be a positive integer within the supported range' },
        { status: 400 }
      );
    }

    const existingUser = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, loyaltyPoints: true },
    });
    if (!existingUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    const isDeduction = type === 'redeem' || type === 'expire';
    if (isDeduction && existingUser.loyaltyPoints < points) {
      return NextResponse.json(
        { error: 'Insufficient loyalty points' },
        { status: 400 }
      );
    }
    if (!isDeduction && existingUser.loyaltyPoints > 2_147_483_647 - points) {
      return NextResponse.json(
        { error: 'The resulting loyalty point balance exceeds the supported limit' },
        { status: 400 }
      );
    }

    const adminId = await getAdminActorId(request);
    const result = await db.$transaction(async (tx) => {
      // Compare-and-set the balance snapshot so concurrent adjustments cannot
      // overwrite each other or drive the points balance below zero.
      const claim = await tx.user.updateMany({
        where: {
          id: userId,
          loyaltyPoints: isDeduction
            ? { equals: existingUser.loyaltyPoints, gte: points }
            : existingUser.loyaltyPoints,
        },
        data: {
          loyaltyPoints: isDeduction ? { decrement: points } : { increment: points },
        },
      });
      if (claim.count !== 1) throw new Error('LOYALTY_POINTS_CONFLICT');

      const updatedUser = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, loyaltyPoints: true },
      });
      if (!updatedUser) throw new Error('LOYALTY_USER_NOT_FOUND');

      let newTier = 'bronze';
      if (updatedUser.loyaltyPoints >= 5000) newTier = 'platinum';
      else if (updatedUser.loyaltyPoints >= 2000) newTier = 'gold';
      else if (updatedUser.loyaltyPoints >= 500) newTier = 'silver';

      const user = await tx.user.update({
        where: { id: userId },
        data: { loyaltyTier: newTier },
        select: { id: true, loyaltyPoints: true, loyaltyTier: true },
      });

      const transaction = await tx.loyaltyTransaction.create({
        data: {
          userId,
          type,
          points: isDeduction ? -points : points,
          description: description || `Admin ${type}`,
        },
      });

      await tx.auditLog.create({
        data: {
          userId: adminId,
          action: 'LOYALTY_ADJUSTMENT',
          entity: 'User',
          entityId: userId,
          details: JSON.stringify({
            type,
            points,
            description,
            newPoints: user.loyaltyPoints,
            newTier: user.loyaltyTier,
          }),
        },
      });

      return { transaction, user };
    });

    return NextResponse.json({
      transaction: result.transaction,
      newPoints: result.user.loyaltyPoints,
      newTier: result.user.loyaltyTier,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'LOYALTY_POINTS_CONFLICT') {
      return NextResponse.json(
        { error: 'تغير رصيد نقاط الولاء أثناء العملية؛ حدّث البيانات وحاول مجدداً.', code: 'LOYALTY_POINTS_CONFLICT' },
        { status: 409 }
      );
    }
    console.error('Error adjusting loyalty points:', error);
    return NextResponse.json(
      { error: 'Failed to adjust loyalty points' },
      { status: 500 }
    );
  }
}
