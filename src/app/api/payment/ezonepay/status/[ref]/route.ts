import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import {
  getEzonePayConfig,
  verifyEzonePayToken,
  refreshEzonePayTransaction,
} from '@/lib/payments/ezonepay';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// GET /api/payment/ezonepay/status/{ref}?t={hmac}
//
// استقصاء حالة دفعة EzonePay — يستخدمه:
//   1) متصفح العميل (شاشة الانتظار في السلة) كل بضع ثوانٍ.
//   2) صفحة الرجوع (return) التي تعيد تحميل نفسها عند التأكيد.
//
// يحقق الرمز الموقّع ثم يجري استقصاء البوابة خادمياً (نفس مسار الإضافة
// الرسمية: تفاصيل الرابط ثم قائمة معاملاته) ويحدّث المعاملة والطلب
// idempotently. القدرة هي الرمز — لا جلسة مطلوبة (كما في status_token
// الرسمي) حتى يعمل الاستقصاء بعد عودة البوابة دون كوكيز مضمونة.
// ═══════════════════════════════════════════════════════════════════════
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ ref: string }> }
) {
  const { ref } = await context.params;
  const t = new URL(request.url).searchParams.get('t') ?? '';

  if (!/^[A-Za-z0-9_.-]{5,64}$/.test(ref)) {
    return NextResponse.json(
      { success: false, error: 'مرجع دفعة غير صالح' },
      { status: 400 }
    );
  }

  const txn = await db.paymentTransaction.findUnique({ where: { id: ref } });
  if (!txn || txn.method !== 'ezonepay') {
    return NextResponse.json(
      { success: false, error: 'دفعة غير موجودة' },
      { status: 404 }
    );
  }

  let mode: string = txn.gatewayName === 'ezonepay-mock' ? 'mock' : 'production';
  try {
    const meta = JSON.parse(txn.metadata ?? '{}') as Record<string, unknown>;
    if (typeof meta.mode === 'string' && meta.mode) mode = meta.mode;
  } catch { /* اشتقاق من gatewayName */ }
  if (txn.gatewayName === 'ezonepay-mock') mode = 'mock';
  const config = getEzonePayConfig(mode);

  if (!verifyEzonePayToken(config, ref, t)) {
    return NextResponse.json(
      { success: false, error: 'رمز تحقق الدفعة غير صالح' },
      { status: 403 }
    );
  }

  const refresh = await refreshEzonePayTransaction(ref);
  if (!refresh) {
    return NextResponse.json(
      { success: false, error: 'دفعة غير موجودة' },
      { status: 404 }
    );
  }

  return NextResponse.json(
    {
      success: true,
      reference: ref,
      status: refresh.status,
      paid: refresh.paid,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
