import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth-utils';
import { cancelCustomerOrder, CustomerCancellationError, type CustomerCancellationErrorCode } from '@/lib/order-cancellation';

export const runtime = 'nodejs';

// POST /api/orders/[id]/cancel — shared atomic customer cancellation
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;

    const { id } = await params;
    if (!id) {
      return NextResponse.json({ error: 'معرف الطلب مطلوب' }, { status: 400 });
    }

    let reason = '';
    try {
      const body = await request.json();
      if (typeof body.reason === 'string') reason = body.reason.trim().slice(0, 500);
    } catch {
      // Optional request body.
    }

    const cancelled = await cancelCustomerOrder({
      orderId: id,
      userId: authResult.userId,
      reason,
    });

    return NextResponse.json({
      success: true,
      message: 'تم إلغاء الطلب بنجاح',
      order: {
        id: cancelled.id,
        orderNumber: cancelled.orderNumber,
        status: cancelled.status,
        cancelledAt: cancelled.cancelledAt.toISOString(),
      },
      refundedPoints: cancelled.refundedPoints,
    });
  } catch (error) {
    if (error instanceof CustomerCancellationError) {
      const responses: Record<CustomerCancellationErrorCode, { status: number; message: string }> = {
        ORDER_NOT_FOUND: { status: 404, message: 'الطلب غير موجود' },
        ORDER_FORBIDDEN: { status: 403, message: 'غير مصرح — لا يمكنك إلغاء طلب لا يخصك' },
        ORDER_NOT_CANCELLABLE: { status: 409, message: 'الطلب لم يعد قابلاً للإلغاء' },
        ORDER_STOCK_RESERVATION_INCONSISTENT: { status: 409, message: 'تعذر إلغاء الطلب بسبب عدم اتساق حجز المخزون؛ لم تُنفذ أي تغييرات' },
        ORDER_COUPON_USAGE_INCONSISTENT: { status: 409, message: 'تعذر إلغاء الطلب بسبب عدم اتساق استخدام الكوبون؛ لم تُنفذ أي تغييرات' },
        ORDER_LOYALTY_BALANCE_INCONSISTENT: { status: 409, message: 'تعذر إلغاء الطلب بسبب عدم اتساق نقاط الولاء؛ لم تُنفذ أي تغييرات' },
      };
      const response = responses[error.code];
      return NextResponse.json({ error: response.message, code: error.code }, { status: response.status });
    }
    console.error('[ORDER_CANCEL_POST]', error);
    return NextResponse.json({ error: 'فشل في إلغاء الطلب' }, { status: 500 });
  }
}
