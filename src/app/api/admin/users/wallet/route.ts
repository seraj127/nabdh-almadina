import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin, getSessionUser } from '@/lib/auth-utils';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/admin/users/wallet — wallet operations by admin
//
// Two operation modes:
//
// 1) DEPOSIT APPROVAL (Phase 1 / C-01):
//    body: { action: 'approve' | 'reject', transactionId, note? }
//    Approve/reject a customer's PENDING deposit (WalletTransaction type=
//    'deposit', status='pending'). Approval atomically:
//      - conditionally flips the transaction to completed (single winner;
//        concurrent approvals collide on the same row → one 409)
//      - credits the user's balance by the RECORDED amount (never a
//        client-supplied amount)
//      - writes the authoritative AuditLog approval record with the
//        VERIFIED admin session identity (never x-user-id header, never a
//        free-text reference/description)
//
// 2) MANUAL LEDGER ADJUSTMENT (kept from legacy, now hardened):
//    body: { userId, amount, type, description }
//    - description (reason) is MANDATORY
//    - amount must be a finite positive number with ≤2 decimals
//    - withdrawal is guarded by a conditional update (never below zero)
//    - every action writes an AuditLog with the verified session identity
//
// All DB mutations for one request run inside ONE $transaction; every
// conditional update result is checked — a failure throws and rolls back
// the WHOLE transaction (no partial change).
// ═══════════════════════════════════════════════════════════════════════
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  // Verified identity for audit records — never trust x-user-id header.
  const sessionUser = await getSessionUser(request);
  const adminId = sessionUser?.userId ?? null;

  try {
    const body = await request.json().catch(() => null);
    if (!body) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { action, transactionId, note } = body as {
      action?: string;
      transactionId?: string;
      note?: string;
    };

    // ─────────────────────────────────────────────────────────────────
    // MODE 1: deposit approval / rejection
    // ─────────────────────────────────────────────────────────────────
    if (action === 'approve' || action === 'reject') {
      if (!transactionId || typeof transactionId !== 'string') {
        return NextResponse.json(
          { error: 'transactionId is required for approve/reject' },
          { status: 400 }
        );
      }

      const decision = action === 'approve' ? 'completed' : 'failed';

      const result = await db.$transaction(async (tx) => {
        // Read the recorded transaction — amount and owner come ONLY
        // from this record, never from the request body.
        const txn = await tx.walletTransaction.findUnique({
          where: { id: transactionId },
        });
        if (!txn) throw new Error('TXN_NOT_FOUND');
        if (txn.type !== 'deposit') throw new Error('NOT_A_DEPOSIT');
        if (txn.status !== 'pending') throw new Error('ALREADY_PROCESSED');

        const amount = Number(txn.amount);

        // Record-level integrity checks before any money moves:
        // positive & finite amount, and the transaction belongs to an
        // existing user.
        if (!Number.isFinite(amount) || amount <= 0) {
          throw new Error('TXN_AMOUNT_INVALID');
        }
        const owner = await tx.user.findUnique({
          where: { id: txn.userId },
          select: { id: true, isActive: true },
        });
        if (!owner) throw new Error('OWNER_NOT_FOUND');

        // Conditional claim: exactly one transition pending → decision.
        // A concurrent second approval/rejection finds count = 0 and the
        // whole transaction rolls back.
        const claimed = await tx.walletTransaction.updateMany({
          where: { id: transactionId, status: 'pending' },
          data: { status: decision },
        });
        if (claimed.count !== 1) throw new Error('ALREADY_PROCESSED');

        // Credit balance ONLY on approval, and only after the claim won.
        let newBalance: number | null = null;
        if (decision === 'completed') {
          const updated = await tx.user.update({
            where: { id: txn.userId },
            data: { walletBalance: { increment: amount } },
          });
          newBalance = Number(updated.walletBalance);
        }

        // Authoritative approval record. The customer-facing
        // WalletTransaction.description is display text only — it is NOT
        // consulted anywhere as the approver identity.
        await tx.auditLog.create({
          data: {
            userId: adminId,
            action:
              decision === 'completed'
                ? 'WALLET_DEPOSIT_APPROVE'
                : 'WALLET_DEPOSIT_REJECT',
            entity: 'WalletTransaction',
            entityId: transactionId,
            details: {
              targetUserId: txn.userId,
              amount,
              decision,
              adminNote: note ?? null,
              // Machine-readable provenance for the approval identity:
              verifiedSessionUserId: adminId,
              sessionPlatform: sessionUser?.platform ?? 'admin',
            },
            ip: request.headers.get('x-forwarded-for') || null,
          },
        });

        return { txn, newBalance };
      });

      const { txn, newBalance } = result;

      return NextResponse.json(
        {
          transaction: serializeDecimal(txn),
          newBalance,
          message:
            decision === 'completed'
              ? 'تمت الموافقة على الإيداع وإضافة المبلغ للمحفظة'
              : 'تم رفض طلب الإيداع دون أي تغيير في الرصيد',
        },
        { status: 200 }
      );
    }

    // ─────────────────────────────────────────────────────────────────
    // MODE 2: manual ledger adjustment (hardened legacy path)
    // ─────────────────────────────────────────────────────────────────
    const { userId, amount, type, description } = body as {
      userId?: string;
      amount?: unknown;
      type?: string;
      description?: string;
    };

    if (!userId || amount === undefined || !type) {
      return NextResponse.json(
        { error: 'userId, amount, and type are required' },
        { status: 400 }
      );
    }

    const validTypes = ['deposit', 'withdrawal', 'refund', 'cashback', 'adjustment'];
    if (!validTypes.includes(type)) {
      return NextResponse.json(
        { error: 'Invalid transaction type' },
        { status: 400 }
      );
    }

    // Reason is mandatory for every manual ledger action.
    if (!description || typeof description !== 'string' || description.trim() === '') {
      return NextResponse.json(
        { error: 'description (reason) is required for manual wallet adjustments' },
        { status: 400 }
      );
    }

    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json(
        { error: 'amount must be a finite positive number' },
        { status: 400 }
      );
    }

    if (Math.round(amount * 100) / 100 !== amount) {
      return NextResponse.json(
        { error: 'amount may not have more than 2 decimal places' },
        { status: 400 }
      );
    }

    const result = await db.$transaction(async (tx) => {
      // Withdrawal must never push the balance below zero — enforced with
      // a conditional update (single statement, race-safe).
      if (type === 'withdrawal') {
        const guarded = await tx.user.updateMany({
          where: { id: userId, walletBalance: { gte: amount } },
          data: { walletBalance: { decrement: amount } },
        });
        if (guarded.count !== 1) throw new Error('INSUFFICIENT_BALANCE');
      } else {
        await tx.user.update({
          where: { id: userId },
          data: { walletBalance: { increment: amount } },
        });
      }

      const transaction = await tx.walletTransaction.create({
        data: {
          userId,
          type,
          amount: type === 'withdrawal' ? -amount : amount,
          description: description.trim(),
          status: 'completed',
        },
      });

      await tx.auditLog.create({
        data: {
          userId: adminId,
          action: 'WALLET_MANUAL_ADJUST',
          entity: 'WalletTransaction',
          entityId: transaction.id,
          details: {
            targetUserId: userId,
            type,
            amount,
            reason: description.trim(),
            verifiedSessionUserId: adminId,
          },
          ip: request.headers.get('x-forwarded-for') || null,
        },
      });

      return transaction;
    });

    const updatedUser = await db.user.findUnique({
      where: { id: userId },
      select: { walletBalance: true },
    });

    return NextResponse.json({
      transaction: serializeDecimal(result),
      newBalance: updatedUser ? Number(updatedUser.walletBalance) : null,
    });
  } catch (error) {
    if (error instanceof Error) {
      switch (error.message) {
        case 'TXN_NOT_FOUND':
          return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
        case 'NOT_A_DEPOSIT':
          return NextResponse.json(
            { error: 'Only deposit transactions can be approved/rejected' },
            { status: 400 }
          );
        case 'ALREADY_PROCESSED':
          return NextResponse.json(
            { error: 'This deposit request was already processed' },
            { status: 409 }
          );
        case 'TXN_AMOUNT_INVALID':
          return NextResponse.json(
            { error: 'Recorded deposit amount is invalid — refusing to process' },
            { status: 409 }
          );
        case 'OWNER_NOT_FOUND':
          return NextResponse.json(
            { error: 'Deposit owner account not found — refusing to process' },
            { status: 409 }
          );
        case 'INSUFFICIENT_BALANCE':
          return NextResponse.json(
            { error: 'Insufficient wallet balance for withdrawal' },
            { status: 400 }
          );
      }
    }
    console.error('Error adjusting wallet:', error);
    return NextResponse.json({ error: 'Failed to adjust wallet' }, { status: 500 });
  }
}
