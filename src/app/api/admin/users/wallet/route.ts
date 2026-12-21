import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { getAdminActorId, requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// POST /api/admin/users/wallet — Adjust user wallet balance
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'A valid request object is required' }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const { userId, amount, type, description, transactionId, action } = input;
    const actorId = await getAdminActorId(request);

    // Deposit review is a separate operation; reject mixed or ambiguous payloads.
    if (transactionId !== undefined || action !== undefined) {
      const allowedKeys = new Set(['transactionId', 'action']);
      if (Object.keys(input).some((key) => !allowedKeys.has(key)) ||
          typeof transactionId !== 'string' || transactionId.trim().length === 0 ||
          transactionId.length > 128 ||
          (action !== 'approve' && action !== 'reject')) {
        return NextResponse.json(
          { error: 'transactionId and an approve/reject action are required' },
          { status: 400 }
        );
      }

      const pendingDeposit = await db.walletTransaction.findUnique({
        where: { id: transactionId },
      });
      if (!pendingDeposit) {
        return NextResponse.json({ error: 'Wallet transaction not found' }, { status: 404 });
      }
      if (pendingDeposit.type !== 'deposit' || pendingDeposit.status !== 'pending') {
        return NextResponse.json(
          { error: 'Only pending deposit requests can be approved or rejected' },
          { status: 409 }
        );
      }

      try {
        const result = await db.$transaction(async (tx) => {
          const claim = await tx.walletTransaction.updateMany({
            where: { id: transactionId, type: 'deposit', status: 'pending' },
            data: { status: action === 'approve' ? 'completed' : 'failed' },
          });
          if (claim.count !== 1) throw new Error('WALLET_DEPOSIT_ALREADY_REVIEWED');

          let newBalance: number | undefined;
          if (action === 'approve') {
            const updatedUser = await tx.user.update({
              where: { id: pendingDeposit.userId },
              data: { walletBalance: { increment: pendingDeposit.amount } },
              select: { walletBalance: true },
            });
            newBalance = Number(updatedUser.walletBalance);
          }

          await tx.auditLog.create({
            data: {
              userId: actorId,
              action: action === 'approve' ? 'WALLET_DEPOSIT_APPROVED' : 'WALLET_DEPOSIT_REJECTED',
              entity: 'WalletTransaction',
              entityId: transactionId,
              details: JSON.stringify({ userId: pendingDeposit.userId, amount: pendingDeposit.amount, action }),
            },
          });

          return { newBalance };
        });

        return NextResponse.json({
          success: true,
          status: action === 'approve' ? 'completed' : 'failed',
          newBalance: result.newBalance,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'WALLET_DEPOSIT_ALREADY_REVIEWED') {
          return NextResponse.json(
            { error: 'Deposit request has already been reviewed', code: 'WALLET_DEPOSIT_ALREADY_REVIEWED' },
            { status: 409 }
          );
        }
        throw error;
      }
    }

    const allowedAdjustmentKeys = new Set(['userId', 'amount', 'type', 'description']);
    if (Object.keys(input).some((key) => !allowedAdjustmentKeys.has(key)) ||
        typeof userId !== 'string' || userId.trim().length === 0 || userId.length > 128 ||
        amount === undefined || typeof type !== 'string' ||
        (description !== undefined && (typeof description !== 'string' || description.length > 500))) {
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

    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > Number.MAX_SAFE_INTEGER) {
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
          description: typeof description === 'string' && description.trim()
            ? description.trim()
            : `Admin ${type}`,
          status: 'completed',
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: 'ADMIN_WALLET_ADJUSTMENT',
          entity: 'WalletTransaction',
          entityId: transaction.id,
          details: JSON.stringify({
            customerUserId: userId,
            type,
            amount,
            currency: 'LYD',
            resultingBalance: Number(updatedUser.walletBalance),
          }),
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
