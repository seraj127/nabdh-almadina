import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin, requireAuth } from '@/lib/auth-utils';
import { serializeDecimal } from '@/lib/serialize';
import { refundPayment } from '@/lib/payment';

export const dynamic = "force-dynamic";

// ═══════════════════════════════════════════════════════════
// GET /api/payment/[id]
// Get payment transaction details
// ═══════════════════════════════════════════════════════════
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId: authUserId } = authResult;

    const { id } = await params;

    const txn = await db.paymentTransaction.findUnique({
      where: { id },
    });

    if (!txn) {
      return NextResponse.json(
        { error: 'Transaction not found' },
        { status: 404 }
      );
    }

    // Verify the authenticated user owns this transaction
    if (txn.userId && txn.userId !== authUserId) {
      return NextResponse.json(
        { error: 'Forbidden – you can only view your own transactions' },
        { status: 403 }
      );
    }

    return NextResponse.json({ transaction: serializeDecimal(txn) });
  } catch (error) {
    console.error('[PAYMENT_GET]', error);
    return NextResponse.json(
      { error: 'Failed to fetch payment transaction' },
      { status: 500 }
    );
  }
}

// Thrown inside an approve/failed transaction when the linked order is
// already refunded. The transaction rolls back, then the handler maps it to
// 409 so the payment state is never committed on its own.
class RefundedOrderError extends Error {
  constructor() {
    super('Order is already refunded');
    this.name = 'RefundedOrderError';
  }
}

// ═══════════════════════════════════════════════════════════
// PATCH /api/payment/[id]
// Admin update payment status (approve bank transfer, refund, etc.)
// Body: { action, status?, reason? }
// ═══════════════════════════════════════════════════════════
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;
    const { id } = await params;
    const body = await request.json();
    const { action, status, reason } = body;

    // ── Request-shape validation (before any database access) ──
    // Reject contradictory action/status pairs and unknown values instead of
    // silently ignoring one of the fields.
    const VALID_ACTIONS = ['approve', 'reject', 'refund'] as const;
    const VALID_STATUSES = ['pending', 'processing', 'completed', 'failed', 'refunded', 'cancelled'] as const;
    const ACTION_STATUS_PAIR: Record<string, string> = {
      approve: 'completed',
      reject: 'cancelled',
      refund: 'refunded',
    };

    const hasAction = action !== undefined && action !== null;
    const hasStatus = status !== undefined && status !== null;

    if (hasAction && !VALID_ACTIONS.includes(action)) {
      return NextResponse.json(
        { error: `Invalid action. Must be one of: ${VALID_ACTIONS.join(', ')}` },
        { status: 400 }
      );
    }

    if (hasStatus && !VALID_STATUSES.includes(status)) {
      return NextResponse.json(
        { error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` },
        { status: 400 }
      );
    }

    if (hasAction && hasStatus && ACTION_STATUS_PAIR[action] !== status) {
      return NextResponse.json(
        { error: `Conflicting action '${action}' and status '${status}'` },
        { status: 400 }
      );
    }

    if (action === 'refund' && (typeof reason !== 'string' || reason.trim() === '')) {
      return NextResponse.json(
        { error: 'Refund reason is required' },
        { status: 400 }
      );
    }

    if (!hasAction && !hasStatus) {
      return NextResponse.json(
        { error: 'Action or status is required' },
        { status: 400 }
      );
    }

    const txn = await db.paymentTransaction.findUnique({
      where: { id },
    });

    if (!txn) {
      return NextResponse.json(
        { error: 'Transaction not found' },
        { status: 404 }
      );
    }

    // ── Refund payment (the only path to 'refunded') ─────
    if (action === 'refund') {
      const result = await refundPayment(id, reason);
      return NextResponse.json(result, { status: result.success ? 200 : 409 });
    }

    // ── Refunded is a terminal state ─────────────────────
    if (txn.status === 'refunded') {
      return NextResponse.json(
        { error: 'Refunded transactions are final and cannot be changed' },
        { status: 409 }
      );
    }

    // ── Approve bank transfer ────────────────────────────
    if (action === 'approve' || status === 'completed') {
      if (txn.method !== 'bank_transfer' || txn.status !== 'pending') {
        return NextResponse.json(
          { error: 'Only pending bank transfers can be approved' },
          { status: 409 }
        );
      }

      let approved: boolean;

      try {
        approved = await db.$transaction(async (tx) => {
          // Conditional claim prevents a double approval race.
          const claim = await tx.paymentTransaction.updateMany({
            where: { id, status: 'pending' },
            data: {
              status: 'completed',
              paidAt: new Date(),
              metadata: JSON.stringify({
                ...(txn.metadata ? JSON.parse(txn.metadata) : {}),
                approvedAt: new Date().toISOString(),
                approvedBy: 'admin',
              }),
            },
          });

          if (claim.count !== 1) return false;

          // Update the order in the same transaction, but never resurrect an
          // order that has already been recorded as refunded.
          if (txn.orderId) {
            const orderClaim = await tx.order.updateMany({
              where: { id: txn.orderId, paymentStatus: { not: 'refunded' } },
              data: { paymentStatus: 'paid' },
            });

            if (orderClaim.count !== 1) {
              const order = await tx.order.findUnique({
                where: { id: txn.orderId },
                select: { paymentStatus: true },
              });

              if (order?.paymentStatus === 'refunded') {
                throw new RefundedOrderError();
              }

              // Missing order or an unexpected state: fail loudly so the
              // payment claim above is rolled back as well.
              throw new Error('Order not found for approved payment');
            }
          }

          return true;
        });
      } catch (error) {
        if (error instanceof RefundedOrderError) {
          return NextResponse.json(
            { error: 'Cannot approve payment: order is already refunded' },
            { status: 409 }
          );
        }
        throw error;
      }

      if (!approved) {
        return NextResponse.json(
          { error: 'Payment is no longer approvable' },
          { status: 409 }
        );
      }

      return NextResponse.json({ success: true, message: 'Bank transfer approved' });
    }

    // ── Reject bank transfer ─────────────────────────────
    if (action === 'reject' || status === 'cancelled') {
      if (txn.status !== 'pending' && txn.status !== 'processing') {
        return NextResponse.json(
          { error: 'Only pending or processing payments can be rejected' },
          { status: 409 }
        );
      }

      const rejected = await db.$transaction(async (tx) => {
        // Conditional claim: the pre-read snapshot is only an early check.
        // The write itself must prove the transaction is still rejectable.
        const claim = await tx.paymentTransaction.updateMany({
          where: { id, status: { in: ['pending', 'processing'] } },
          data: {
            status: 'cancelled',
            metadata: JSON.stringify({
              ...(txn.metadata ? JSON.parse(txn.metadata) : {}),
              cancelledAt: new Date().toISOString(),
              cancelledBy: 'admin',
              reason: reason || 'Rejected by admin',
            }),
          },
        });

        return claim.count === 1;
      });

      if (!rejected) {
        return NextResponse.json(
          { error: 'Payment is no longer rejectable' },
          { status: 409 }
        );
      }

      return NextResponse.json({ success: true, message: 'Payment cancelled' });
    }

    // ── Generic status update (non-financial only) ───────
    if (status) {
      const GENERIC_STATUSES = ['pending', 'processing', 'failed'] as const;

      if (!GENERIC_STATUSES.includes(status)) {
        return NextResponse.json(
          { error: `Status '${status}' must be changed through its dedicated action` },
          { status: 409 }
        );
      }

      // Idempotent self-transition: no database write. We re-read the row so
      // the response reflects the most recently observed state instead of the
      // snapshot above. This is a best-effort re-check, not a claim: because
      // the no-op writes nothing, the row can still change between this read
      // and the response reaching the client.
      if (txn.status === status) {
        const current = await db.paymentTransaction.findUnique({ where: { id } });

        if (!current) {
          return NextResponse.json(
            { error: 'Transaction not found' },
            { status: 404 }
          );
        }

        if (current.status !== status) {
          return NextResponse.json(
            { error: 'Payment status changed since it was read' },
            { status: 409 }
          );
        }

        return NextResponse.json({ transaction: serializeDecimal(current) });
      }

      const GENERIC_TRANSITIONS: Record<string, readonly string[]> = {
        pending: ['processing', 'failed'],
        processing: ['failed'],
        failed: [],
      };
      const allowedTargets = GENERIC_TRANSITIONS[txn.status];

      if (!allowedTargets || !allowedTargets.includes(status)) {
        return NextResponse.json(
          { error: `Cannot transition payment from '${txn.status}' to '${status}'` },
          { status: 409 }
        );
      }

      const updatedTxn = await db.$transaction(async (tx) => {
        // Conditional claim: the matrix above is based on a snapshot, so the
        // write must prove the transaction has not changed since it was read.
        const claim = await tx.paymentTransaction.updateMany({
          where: { id, status: txn.status },
          data: { status },
        });

        if (claim.count !== 1) return null;

        // Never downgrade an order that has already been recorded as refunded.
        // If the refunded-safe claim matches nothing, inspect the order: a
        // refunded order is a conflict, and a missing order is an integrity
        // failure. In both cases we throw so the payment transition above is
        // rolled back instead of being committed on its own.
        if (txn.orderId && status === 'failed') {
          const orderClaim = await tx.order.updateMany({
            where: { id: txn.orderId, paymentStatus: { not: 'refunded' } },
            data: { paymentStatus: 'failed' },
          });

          if (orderClaim.count !== 1) {
            const order = await tx.order.findUnique({
              where: { id: txn.orderId },
              select: { paymentStatus: true },
            });

            if (order?.paymentStatus === 'refunded') {
              throw new RefundedOrderError();
            }

            throw new Error('Order not found for failed payment');
          }
        }

        return tx.paymentTransaction.findUnique({ where: { id } });
      });

      if (!updatedTxn) {
        return NextResponse.json(
          { error: 'Payment status changed since it was read' },
          { status: 409 }
        );
      }

      return NextResponse.json({ transaction: serializeDecimal(updatedTxn) });
    }

    return NextResponse.json(
      { error: 'Action or status is required' },
      { status: 400 }
    );
  } catch (error) {
    // A generic failed transition throws RefundedOrderError after the payment
    // claim has already run inside the transaction. Returning here lets the
    // rejected transaction roll back, so the payment is not marked failed
    // while its order stays refunded.
    if (error instanceof RefundedOrderError) {
      return NextResponse.json(
        { error: 'Cannot change payment status: order is already refunded' },
        { status: 409 }
      );
    }

    console.error('[PAYMENT_PATCH]', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to update payment' },
      { status: 500 }
    );
  }
}
