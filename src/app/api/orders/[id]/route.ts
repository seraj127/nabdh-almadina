import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth-utils';
import { cancelCustomerOrder, CustomerCancellationError, type CustomerCancellationErrorCode } from '@/lib/order-cancellation';

export const dynamic = "force-dynamic";

// ─── PATCH /api/orders/[id] — Cancel an order ───────────────────────

export async function PATCH(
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
      order: cancelled,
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
    console.error('[ORDER_CANCEL_PATCH]', error);
    return NextResponse.json({ error: 'فشل في إلغاء الطلب' }, { status: 500 });
  }
}

// ─── GET /api/orders/[id] ───────────────────────────────────────

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId: authUserId } = authResult;

    const { id } = await params;

    if (!id) {
      return NextResponse.json(
        { error: 'معرف الطلب مطلوب' },
        { status: 400 }
      );
    }

    const order = await db.order.findUnique({
      where: { id },
      include: {
        items: true,
        statusLog: {
          orderBy: { createdAt: 'desc' },
        },
        address: true,
      },
    });

    if (!order) {
      return NextResponse.json(
        { error: 'الطلب غير موجود' },
        { status: 404 }
      );
    }

    // Verify the authenticated user owns this order
    if (order.userId !== authUserId) {
      return NextResponse.json(
        { error: 'Forbidden – you can only view your own orders' },
        { status: 403 }
      );
    }

    // Parse shipping address details from address notes if available
    let shippingAddress: Record<string, unknown> | null = null;
    if (order.address) {
      let parsedNotes: Record<string, unknown> = {};
      try {
        parsedNotes = JSON.parse(order.address.notes || '{}');
      } catch {
        // notes might not be JSON
      }

      shippingAddress = {
        id: order.address.id,
        fullName: (parsedNotes.fullName as string) || '',
        phone: (parsedNotes.phone as string) || '',
        city: order.address.city,
        cityId: (parsedNotes.cityId as string) || null,
        area: order.address.area,
        areaId: (parsedNotes.areaId as string) || null,
        address: order.address.address,
        notes: (parsedNotes.userNotes as string) || null,
        label: order.address.label,
      };
    }

    const formattedOrder = {
      id: order.id,
      orderNumber: order.orderNumber,
      userId: order.userId,
      status: order.status,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      subtotal: Number(order.subtotal),
      deliveryFee: Number(order.deliveryFee),
      discount: Number(order.discount),
      total: Number(order.total),
      currency: order.currency,
      notes: order.notes,
      addressId: order.addressId,
      shippingAddress,
      items: order.items.map((item) => ({
        id: item.id,
        productId: item.productId,
        nameAr: item.nameAr,
        nameEn: item.nameEn,
        price: Number(item.price),
        quantity: item.quantity,
        total: Number(item.total),
        image: item.image,
      })),
      statusLog: order.statusLog.map((log) => ({
        id: log.id,
        status: log.status,
        note: log.note,
        createdAt: log.createdAt,
      })),
      fraudScore: order.fraudScore,
      fraudFlagged: order.fraudFlagged,
      deliveredAt: order.deliveredAt,
      cancelledAt: order.cancelledAt,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };

    return NextResponse.json({ order: formattedOrder });
  } catch (error) {
    console.error('Error fetching order:', error);
    return NextResponse.json(
      { error: 'فشل في جلب الطلب' },
      { status: 500 }
    );
  }
}
