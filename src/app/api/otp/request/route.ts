import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { checkRateLimit } from '@/lib/rate-limit';
import { getSessionUser } from '@/lib/auth-utils';
import { requestOtp, isOtpPurpose, OTP_COOLDOWN_SEC } from '@/lib/otp';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// POST /api/otp/request — طلب رمز تحقق
//
// الجسم: { phone, purpose }
//   purpose = 'phone_verify'   → يتطلب جلسة مستخدم (توثيق هاتف الحساب نفسه)
//   purpose = 'password_reset' → للهواتف المسجلة فقط (نفس قاعدة مسار النسيان)
//
// الحدود: 5 طلبات/دقيقة/IP + تهدئة 60 ثانية/هاتف + سقف 5/ساعة/هاتف.
// الإغلاق الآمن: بلا قناة SMS مهيأة → 503 (لا توليد رموز بلا إرسال فعلي).
// ═══════════════════════════════════════════════════════════════════════

export async function POST(request: NextRequest) {
  // حد معدل IP عام (طبقة أولى فوق حدود قاعدة البيانات)
  const ipLimited = checkRateLimit(request, { limit: 5, windowMs: 60 * 1000 });
  if (ipLimited) return ipLimited;

  try {
    const body = await request.json();
    const { phone, purpose } = body as { phone?: string; purpose?: string };

    if (!phone || typeof phone !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Phone number is required' },
        { status: 400 }
      );
    }
    if (!isOtpPurpose(purpose)) {
      return NextResponse.json(
        { success: false, error: 'Invalid purpose' },
        { status: 400 }
      );
    }

    let userId: string | undefined;

    if (purpose === 'phone_verify') {
      // توثيق الهاتف يتطلب جلسة — ولا يُوثَّق إلا هاتف الحساب نفسه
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
      // الهاتف المطلوب توثيقه يجب أن يكون هاتف الحساب المسجّل
      const { normalizeLibyanMobile } = await import('@/lib/sms/resala');
      const wanted = normalizeLibyanMobile(phone);
      const owned = normalizeLibyanMobile(user.phone);
      if (!wanted || wanted !== owned) {
        return NextResponse.json(
          { success: false, error: 'الرقم المدخل لا يطابق رقم الحساب المسجّل' },
          { status: 400 }
        );
      }
      userId = user.id;
    }

    if (purpose === 'password_reset') {
      // نفس قاعدة مسار نسيان كلمة المرور: لا رموز لهواتف غير مسجلة
      // البحث بكل صيغ الرقم الليبي المعروفة (+218…/09…/9…)
      const { normalizePhone, getPhoneVariants } = await import('@/lib/phone-utils');
      const variants = getPhoneVariants(normalizePhone(phone.trim()));
      let existing: { id: string } | null = null;
      for (const variant of variants) {
        existing = await db.user.findUnique({ where: { phone: variant }, select: { id: true } });
        if (existing) break;
      }
      if (!existing) {
        return NextResponse.json(
          { success: false, error: 'لا يوجد حساب مرتبط بهذا الرقم. يرجى التأكد من الرقم أو إنشاء حساب جديد.' },
          { status: 404 }
        );
      }
      userId = existing.id;
    }

    const result = await requestOtp({ phone, purpose, userId });

    if (!result.ok) {
      const status =
        result.code === 'OTP_INVALID_PHONE' || result.code === 'SMS_INVALID_PHONE' ? 400 :
        result.code === 'OTP_COOLDOWN' ? 429 :
        result.code === 'OTP_RATE_LIMITED' ? 429 :
        result.code === 'SMS_NOT_CONFIGURED' ? 503 :
        result.code === 'SMS_PROVIDER_REJECTED' ? 502 : 503;

      const errorMessages: Record<string, string> = {
        OTP_INVALID_PHONE: 'رقم الهاتف غير صالح — يجب أن يكون رقماً ليبياً (091/092/093/094)',
        OTP_COOLDOWN: `طلبت رمزاً منذ قليل — انتظر ${result.retryAfterSec ?? OTP_COOLDOWN_SEC} ثانية`,
        OTP_RATE_LIMITED: 'تجاوزت الحد المسموح من الطلبات — حاول بعد ساعة',
        SMS_NOT_CONFIGURED: 'خدمة الرسائل غير مهيأة على الخادم (SMS_MODE)',
        SMS_INVALID_PHONE: 'رفض مزوّد الرسائل صيغة الرقم — تأكد أنه رقم ليبي صحيح (091/092/093/094)',
        SMS_PROVIDER_REJECTED: 'رفض مزوّد الرسائل الطلب — راجع إعدادات الحساب لدى المزوّد',
        SMS_PROVIDER_UNREACHABLE: 'تعذر الوصول إلى مزوّد الرسائل',
      };

      return NextResponse.json(
        {
          success: false,
          error: errorMessages[result.code] || 'تعذر إرسال الرمز',
          code: result.code,
          ...(result.retryAfterSec ? { retryAfterSec: result.retryAfterSec } : {}),
        },
        { status }
      );
    }

    const response: Record<string, unknown> = {
      success: true,
      message: 'تم إرسال رمز التحقق إلى هاتفك',
      expiresAt: result.expiresAt.toISOString(),
    };
    // صدى المحاكاة فقط (SMS_MODE=mock و NODE_ENV!=production) — للاختبار المحلي
    if (result.devCode) {
      response.devCode = result.devCode;
    }
    return NextResponse.json(response);
  } catch (error) {
    console.error('[OTP_REQUEST]', error);
    return NextResponse.json(
      { success: false, error: 'An error occurred. Please try again.' },
      { status: 500 }
    );
  }
}
