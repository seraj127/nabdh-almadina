import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin, getSessionUser } from '@/lib/auth-utils';
import { checkRateLimitIdentity } from '@/lib/rate-limit';
import { createRefundWithGuards, listRefundsForOrder, RefundError } from '@/lib/refunds';
import { OrderSideEffectError } from '@/lib/order-side-effects';
import { isDbDeadlock } from '@/lib/order-side-effects';

export const runtime = 'nodejs';

// ─── GET /api/admin/orders/[id]/refund — the formal refund ledger ───────────
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: 'معرف الطلب مطلوب' }, { status: 400 });
  }

  try {
    const ledger = await listRefundsForOrder(id);
    return NextResponse.json(ledger);
  } catch {
    return NextResponse.json({ error: 'تعذر جلب سجل الاستردادات' }, { status: 500 });
  }
}

// ─── POST /api/admin/orders/[id]/refund — issue a partial/full refund ───────
// Body: { amount: number, reason: string, items?: [{itemId?, productId?, qty?, amount}],
//         gatewayRefundId?: string }
//
// Guards (inside ONE transaction — any failure rolls back everything):
//   REF-01 amount must be positive/finite + reason required
//   REF-02 cumulative ceiling: Σ Refunds + amount ≤ Σ completed payments
//   REF-03 no completed payments recorded
//   REF-04 currency/owner mismatch on wallet path
//   REF-05 order not in a refundable state
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: 'معرف الطلب مطلوب' }, { status: 400 });
  }

  const limited = checkRateLimitIdentity(request, `refund-issue:${id}`, {
    limit: 20,
    windowMs: 60 * 60 * 1000,
  });
  if (limited) return limited;

  let body: { amount?: unknown; reason?: unknown; items?: unknown; gatewayRefundId?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'صيغة الطلب غير صالحة' }, { status: 400 });
  }

  const amount = Number(body.amount);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json(
      { error: 'REF-01', message: 'مبلغ الاسترداد مطلوب ويجب أن يكون موجباً' },
      { status: 400 }
    );
  }
  if (!reason) {
    return NextResponse.json(
      { error: 'REF-01', message: 'سبب الاسترداد مطلوب' },
      { status: 400 }
    );
  }
  if (body.items !== undefined && !Array.isArray(body.items)) {
    return NextResponse.json({ error: 'صيغة بنود الاسترداد غير صالحة' }, { status: 400 });
  }

  try {
    const sessionUser = await getSessionUser(request);
    const actorId = sessionUser?.userId ?? null;

    const result = await db.$transaction(async (tx) => {
      // Re-read the order INSIDE the transaction (owner condition: never
      // trust a value read outside it).
      const order = await tx.order.findUnique({
        where: { id },
        select: {
          id: true,
          userId: true,
          orderNumber: true,
          currency: true,
          paymentMethod: true,
          paymentStatus: true,
          status: true,
          items: { select: { productId: true, quantity: true } },
        },
      });
      if (!order) {
        throw new RefundError('REF-05', 'الطلب غير موجود');
      }

      return await createRefundWithGuards(tx, {
        order,
        amount,
        reason,
        actorId,
        items: Array.isArray(body.items)
          ? (body.items as Array<Record<string, unknown>>).map((it) => ({
              itemId: typeof it.itemId === 'string' ? it.itemId : undefined,
              productId: typeof it.productId === 'string' ? it.productId : undefined,
              qty: Number.isFinite(Number(it.qty)) ? Number(it.qty) : undefined,
              amount: Number(it.amount),
            }))
          : undefined,
        gatewayRefundId: typeof body.gatewayRefundId === 'string' && body.gatewayRefundId
          ? body.gatewayRefundId
          : null,
      });
    });

    return NextResponse.json({
      refundId: result.id,
      kind: result.kind,
      amount: result.amount,
      summary: result.summary,
    });
  } catch (e) {
    if (e instanceof RefundError) {
      const status = e.code === 'REF-02' || e.code === 'REF-05' ? 409 : 400;
      return NextResponse.json({ error: e.code, message: e.message }, { status });
    }
    if (e instanceof OrderSideEffectError) {
      return NextResponse.json({ error: e.code, message: e.message }, { status: 409 });
    }
    if (isDbDeadlock(e)) {
      // F-3/PG: a deadlock victim rolled back completely — retry the refund.
      return NextResponse.json(
        { error: 'تعارض تزامن أثناء الاسترداد — لم يُطبق شيء. أعد المحاولة.', code: 'DEADLOCK_RETRY' },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: 'تعذر تنفيذ الاسترداد' }, { status: 500 });
  }
}
