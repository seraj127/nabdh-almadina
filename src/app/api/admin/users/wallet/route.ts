import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// POST /api/admin/users/wallet — Adjust user wallet balance
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { userId, amount, type, description } = body;

    if (!userId || amount === undefined || !type) {
      return NextResponse.json(
        { error: 'userId, amount, and type are required' },
        { status: 400 }
      );
    }

    const validTypes = [
      'deposit',
      'withdrawal',
      'cashback',
      'adjustment',
    ];
    if (!validTypes.includes(type)) {
      return NextResponse.json(
        { error: 'Invalid transaction type. Refunds must use the payment refund workflow.' },
        { status: 400 }
      );
    }

    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json(
        { error: 'Amount must be a positive finite number' },
        { status: 400 }
      );
    }

    // Get current wallet balance
    const user = await db.user.findUnique({ where: { id: userId } });
    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }

    // For withdrawals, check sufficient balance
    if (type === 'withdrawal' && Number(user.walletBalance) < amount) {
      return NextResponse.json(
        { error: 'Insufficient wallet balance' },
        { status: 400 }
      );
    }

    // Compare-and-set the balance snapshot and create its ledger movement
    // in one transaction. The early balance read is not a concurrency guard.
    const result = await db.$transaction(async (tx) => {
      const balanceChange = await tx.user.updateMany({
        where: { id: userId, walletBalance: user.walletBalance },
        data: {
          walletBalance: type === 'withdrawal'
            ? { decrement: amount }
            : { increment: amount },
        },
      });

      if (balanceChange.count !== 1) {
        throw new Error('WALLET_BALANCE_CONFLICT');
      }

      const updatedUser = await tx.user.findUnique({ where: { id: userId } });
      if (!updatedUser) throw new Error('WALLET_USER_NOT_FOUND');

      const transaction = await tx.walletTransaction.create({
        data: {
          userId,
          type,
          amount: type === 'withdrawal' ? -amount : amount,
          currency: 'LYD',
          description: description || `Admin ${type}`,
          status: 'completed',
        },
      });

      return { transaction, updatedUser };
    });

    return NextResponse.json({
      transaction: serializeDecimal(result.transaction),
      newBalance: Number(result.updatedUser.walletBalance),
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'WALLET_BALANCE_CONFLICT') {
      return NextResponse.json(
        { error: 'تغير رصيد المحفظة أثناء العملية؛ حدّث البيانات وحاول مجدداً.', code: 'WALLET_BALANCE_CONFLICT' },
        { status: 409 }
      );
    }
    console.error('Error adjusting wallet:', error);
    return NextResponse.json(
      { error: 'Failed to adjust wallet' },
      { status: 500 }
    );
  }
}
