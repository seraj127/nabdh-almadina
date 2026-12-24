import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { checkRateLimit } from '@/lib/rate-limit';
import { getSessionUser } from '@/lib/auth-utils';
import { verifyOtp, isOtpPurpose } from '@/lib/otp';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/otp/verify — التحقق من رمز
//
// الجسم: { phone, code, purpose }
//   purpose = 'phone_verify'   → يتطلب جلسة؛ عند النجاح يوسم الحساب phoneVerified
//   purpose = 'password_reset' → تحقق فقط؛ خطوة إعادة التعيين في مسار النسيان
//
// الحدود: 10 محاولات/دقيقة/IP + سقف محاولات لكل رمز (5) ثم حرق الرمز.
// ═══════════════════════════════════════════════════════════════════════

export async function POST(request: NextRequest) {
  const ipLimited = checkRateLimit(request, { limit: 10, windowMs: 60 * 1000 });
  if (ipLimited) return ipLimited;

  try {
    const body = await request.json();
    const { phone, code, purpose } = body as { phone?: string; code?: string; purpose?: string };

    if (!phone || !code) {
      return NextResponse.json(
        { success: false, error: 'Phone and code are required' },
        { status: 400 }
      );
    }
    if (!isOtpPurpose(purpose)) {
      return NextResponse.json(
        { success: false, error: 'Invalid purpose' },
        { status: 400 }
      );
    }

    // توثيق الهاتف: نفس قيود الطلب — هاتف الحساب المسجّل فقط
    let sessionUserId: string | undefined;
    if (purpose === 'phone_verify') {
      const session = await getSessionUser(request);
      if (!session) {
        return NextResponse.json(
          { success: false, error: 'Unauthorized – please log in' },
          { status: 401 }
        );
      }
      const user = await db.user.findUnique({
        where: { id: session.userId },
        select: { id: true, phone: true },
      });
      if (!user) {
        return NextResponse.json(
          { success: false, error: 'Account not found' },
          { status: 401 }
        );
      }
      const { normalizeLibyanMobile } = await import('@/lib/sms/resala');
      const wanted = normalizeLibyanMobile(phone);
      const owned = normalizeLibyanMobile(user.phone);
      if (!wanted || wanted !== owned) {
        return NextResponse.json(
          { success: false, error: 'الرقم المدخل لا يطابق رقم الحساب المسجّل' },
          { status: 400 }
        );
      }
      sessionUserId = user.id;
    }

    const result = await verifyOtp({ phone, code, purpose });

    if (!result.ok) {
      const status =
        result.code === 'OTP_INVALID_PHONE' ? 400 :
        result.code === 'OTP_LOCKED' ? 429 :
        result.code === 'OTP_NOT_FOUND' ? 401 : 401;

      const errorMessages: Record<string, string> = {
        OTP_INVALID_PHONE: 'رقم الهاتف غير صالح',
        OTP_NOT_FOUND: 'لا يوجد رمز مفعّل — اطلب رمزاً جديداً',
        OTP_EXPIRED: 'انتهت صلاحية الرمز — اطلب رمزاً جديداً',
        OTP_LOCKED: 'استُنفدت محاولات التحقق — اطلب رمزاً جديداً',
        OTP_INVALID: 'الرمز غير صحيح',
      };

      return NextResponse.json(
        {
          success: false,
          error: errorMessages[result.code] || 'فشل التحقق',
          code: result.code,
          ...(result.remainingAttempts !== undefined
            ? { remainingAttempts: result.remainingAttempts }
            : {}),
        },
        { status }
      );
    }

    // نجاح — توثيق الهاتف: وسم الحساب
    if (purpose === 'phone_verify' && sessionUserId) {
      await db.user.update({
        where: { id: sessionUserId },
        data: { phoneVerified: true },
      });
    }

    return NextResponse.json({
      success: true,
      message: purpose === 'phone_verify'
        ? 'تم توثيق رقم هاتفك بنجاح'
        : 'تم التحقق من الرمز بنجاح',
      verified: true,
    });
  } catch (error) {
    console.error('[OTP_VERIFY]', error);
    return NextResponse.json(
      { success: false, error: 'An error occurred. Please try again.' },
      { status: 500 }
    );
  }
}
