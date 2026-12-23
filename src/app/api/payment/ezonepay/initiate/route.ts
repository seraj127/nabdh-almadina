import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth-utils';
import { checkRateLimitIdentity } from '@/lib/rate-limit';
import {
  initiateEzonePayOrderPayment,
  resolvePublicOrigin,
} from '@/lib/payments/ezonepay';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/payment/ezonepay/initiate
//
// يبدأ (أو يعيد) دفع طلب عبر بوابة EzonePay:
//   Body: { orderId }
//
// قواعد صارمة (تفعيل «مرحلة البوابة الموقعة» بدل الإغلاق الأمني 410):
//   - المبلغ مشتق من قاعدة البيانات (order.total) — يُرفض أي مبلغ من العميل.
//   - فحص ملكية: الطلب يجب أن يعود للمستخدم المصادَق نفسه.
//   - لا بدء دفع لطلب مدفوع/مسترد أصلاً.
//   - يسمح بمحاولة جديدة إذا فشلت السابقة أو انتهت مهلتها.
// ═══════════════════════════════════════════════════════════════════════
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId } = authResult;

    const limited = checkRateLimitIdentity(request, `ezp-initiate:${userId}`, {
      limit: 20,
      windowMs: 60 * 60 * 1000,
    });
    if (limited) return limited;

    const body = (await request.json().catch(() => ({}))) as { orderId?: string };
    const orderId = body.orderId;
    if (!orderId || typeof orderId !== 'string') {
      return NextResponse.json(
        { error: 'معرّف الطلب مطلوب — orderId' },
        { status: 400 }
      );
    }

    const order = await db.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        userId: true,
        total: true,
        status: true,
        paymentStatus: true,
      },
    });
    if (!order) {
      return NextResponse.json({ error: 'الطلب غير موجود' }, { status: 404 });
    }
    if (order.userId !== userId) {
      return NextResponse.json(
        { error: 'Forbidden – لا يمكنك الدفع عن طلب غيرك' },
        { status: 403 }
      );
    }
    if (['paid', 'refunded', 'partially_refunded'].includes(order.paymentStatus)) {
      return NextResponse.json(
        { error: 'هذا الطلب مدفوع بالفعل — لا حاجة لبدء دفعة جديدة' },
        { status: 400 }
      );
    }
    if (order.status === 'cancelled') {
      return NextResponse.json(
        { error: 'الطلب ملغى — لا يمكن دفع قيمة طلب ملغى' },
        { status: 400 }
      );
    }

    const user = await db.user.findUnique({
      where: { id: userId },
      select: { name: true, phone: true },
    });

    const result = await initiateEzonePayOrderPayment({
      orderId: order.id,
      orderNumber: order.orderNumber,
      userId,
      amount: Number(order.total),
      origin: resolvePublicOrigin(request),
      customerName: user?.name ?? null,
      customerPhone: user?.phone ?? null,
    });

    if (!result.ok) {
      // P-07: an already-active payment session is a CONFLICT (409), not a
      // gateway failure — echo the existing checkoutUrl so the client can
      // resume the same session instead of opening a parallel link.
      if (result.code === 'EZP-ACTIVE') {
        return NextResponse.json(
          {
            success: false,
            code: result.code,
            error: result.error ?? 'توجد جلسة دفع نشطة لهذا الطلب',
            checkoutUrl: result.checkoutUrl,
          },
          { status: 409 }
        );
      }
      return NextResponse.json(
        {
          success: false,
          code: result.code,
          error:
            result.code === 'EZP-CONF'
              ? 'بوابة الدفع غير مُهيأة على الخادم — راجع إعدادات EZONEPAY'
              : `تعذر إنشاء رابط الدفع لدى EzonePay: ${result.error ?? 'خطأ غير معروف'}`,
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      payment: {
        transactionId: result.transactionId,
        reference: result.reference,
        checkoutUrl: result.checkoutUrl,
        token: result.token,
        mode: result.mode,
        gatewayName: result.gatewayName,
        amount: Number(order.total),
      },
    });
  } catch (error) {
    console.error('[EzonePay initiate] error:', error);
    return NextResponse.json(
      { error: 'فشل بدء الدفع — حاول مجدداً' },
      { status: 500 }
    );
  }
}
