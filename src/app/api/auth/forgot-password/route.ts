import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import bcrypt from 'bcryptjs'
import { normalizePhone, getPhoneVariants } from '@/lib/phone-utils'
import { normalizeLibyanMobile } from '@/lib/sms/resala'
import { requestOtp, verifyOtp, matchesVerifiedRecord } from '@/lib/otp'

export const dynamic = "force-dynamic";

// ─── In-memory rate limiter: max 3 sends per phone per minute ──────────
// (طبقة أولى فوق حدود قاعدة البيانات في خدمة OTP: تهدئة 60 ث + سقف ساعة)
const sendAttempts = new Map<string, { count: number; resetAt: number }>()

function isRateLimited(key: string): boolean {
  const now = Date.now()
  const attempt = sendAttempts.get(key)
  if (!attempt || now > attempt.resetAt) {
    sendAttempts.set(key, { count: 1, resetAt: now + 60 * 1000 })
    return false
  }
  if (attempt.count >= 3) return true
  attempt.count++
  return false
}

// ─── Verify/reset attempt limiter (defense in depth فوق سقف محاولات OTP) ──
const verifyAttempts = new Map<string, { count: number; resetAt: number }>()
const MAX_VERIFY_ATTEMPTS = 5
const VERIFY_WINDOW_MS = 10 * 60 * 1000

function consumeVerifyAttempt(phone: string): boolean {
  const now = Date.now()
  const attempt = verifyAttempts.get(phone)
  if (!attempt || now > attempt.resetAt) {
    verifyAttempts.set(phone, { count: 1, resetAt: now + VERIFY_WINDOW_MS })
    return true
  }
  if (attempt.count >= MAX_VERIFY_ATTEMPTS) return false
  attempt.count++
  return true
}

function clearVerifyAttempts(phone: string) {
  verifyAttempts.delete(phone)
}

/** يبحث عن الحساب بكل صيغ الرقم الليبي المعروفة (+218…/09…/9…). */
async function findUserByPhone(rawPhone: string) {
  const variants = getPhoneVariants(normalizePhone(rawPhone.trim()));
  for (const variant of variants) {
    const user = await db.user.findUnique({ where: { phone: variant } });
    if (user) return user;
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════
// POST /api/auth/forgot-password
//
// Actions:
//   1. { action: 'send', phone }           → طلب رمز عبر خدمة OTP الموحدة
//   2. { action: 'verify', phone, code }   → تحقق من الرمز (idempotent خلال 10 د)
//   3. { action: 'reset', phone, code, newPassword } → تحقق + إعادة تعيين
//
// أُغلق العقد القديم الذي كان يخزّن الرمز نصاً صريحاً ويعيده في الاستجابة —
// التخزين الآن HMAC-SHA256 والإرسال عبر مزوّد SMS فعلي (أو المحاكاة).
// ═══════════════════════════════════════════════════════════════════════

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { action, phone, code, newPassword } = body

    // ─── Action: Send OTP ──────────────────────────────────────────────
    if (action === 'send') {
      if (!phone || phone.trim().length === 0) {
        return NextResponse.json(
          { success: false, error: 'Phone number is required' },
          { status: 400 }
        )
      }

      // لا تُرسل رموز إلا لهواتف تنتمي لحسابات موجودة (نفس قاعدة العقد القديم)
      const existingUser = await findUserByPhone(phone)
      if (!existingUser) {
        return NextResponse.json(
          { success: false, error: 'لا يوجد حساب مرتبط بهذا الرقم. يرجى التأكد من الرقم أو إنشاء حساب جديد.' },
          { status: 404 }
        )
      }

      if (isRateLimited(phone.trim())) {
        return NextResponse.json(
          { success: false, error: 'Too many attempts. Please try again later.' },
          { status: 429 }
        )
      }

      const result = await requestOtp({
        phone,
        purpose: 'password_reset',
        userId: existingUser.id,
      })

      if (!result.ok) {
        const status =
          result.code === 'OTP_INVALID_PHONE' ? 400 :
          result.code === 'OTP_COOLDOWN' || result.code === 'OTP_RATE_LIMITED' ? 429 :
          result.code === 'SMS_NOT_CONFIGURED' ? 503 : 502

        const errors: Record<string, string> = {
          OTP_INVALID_PHONE: 'رقم الهاتف غير صالح — يجب أن يكون رقماً ليبياً (091/092/093/094)',
          OTP_COOLDOWN: `طلبت رمزاً منذ قليل — انتظر ${result.retryAfterSec ?? 60} ثانية`,
          OTP_RATE_LIMITED: 'تجاوزت الحد المسموح من الطلبات — حاول بعد ساعة',
          SMS_NOT_CONFIGURED: 'خدمة الرسائل غير مهيأة على الخادم (SMS_MODE)',
          SMS_PROVIDER_REJECTED: 'رفض مزوّد الرسائل الطلب',
          SMS_PROVIDER_UNREACHABLE: 'تعذر الوصول إلى مزوّد الرسائل',
        }

        return NextResponse.json(
          {
            success: false,
            error: errors[result.code] || 'تعذر إرسال الرمز',
            code: result.code,
            ...(result.retryAfterSec ? { retryAfterSec: result.retryAfterSec } : {}),
          },
          { status }
        )
      }

      const response: Record<string, unknown> = {
        success: true,
        message: 'Verification code sent successfully',
        expiresAt: result.expiresAt.toISOString(),
      }
      // صدى المحاكاة فقط (SMS_MODE=mock و NODE_ENV!=production) —
      // العقد القديم كان يعيد الرمز في كل بيئة تطوير؛ الآن المحاكاة فقط.
      if (result.devCode) {
        response.demoCode = result.devCode
      }
      return NextResponse.json(response)
    }

    // ─── Action: Verify OTP ────────────────────────────────────────────
    if (action === 'verify') {
      if (!phone || !code) {
        return NextResponse.json(
          { success: false, error: 'Phone and code are required' },
          { status: 400 }
        )
      }

      const normalizedPhone = phone.trim()

      if (!consumeVerifyAttempt(normalizedPhone)) {
        return NextResponse.json(
          { success: false, error: 'Too many attempts. Please request a new code later.' },
          { status: 429 }
        )
      }

      const result = await verifyOtp({ phone: normalizedPhone, code, purpose: 'password_reset' })

      if (result.ok) {
        clearVerifyAttempts(normalizedPhone)
        return NextResponse.json({ success: true, message: 'Code verified successfully' })
      }

      // Idempotent: إعادة تحقق بنفس الرمز خلال نافذة 10 دقائق تنجح
      // (يعالج الإرسال المزدوج/تحديث الصفحة — نفس سلوك العقد القديم)
      if (result.code === 'OTP_NOT_FOUND' &&
          await matchesVerifiedRecord({ phone: normalizedPhone, code, purpose: 'password_reset' })) {
        clearVerifyAttempts(normalizedPhone)
        return NextResponse.json({ success: true, message: 'Code verified successfully' })
      }

      const status = result.code === 'OTP_LOCKED' ? 429 : 401
      const errors: Record<string, string> = {
        OTP_INVALID_PHONE: 'رقم الهاتف غير صالح',
        OTP_NOT_FOUND: 'Invalid or expired verification code',
        OTP_EXPIRED: 'انتهت صلاحية الرمز — اطلب رمزاً جديداً',
        OTP_LOCKED: 'Too many attempts. Please request a new code later.',
        OTP_INVALID: 'Invalid or expired verification code',
      }
      return NextResponse.json(
        {
          success: false,
          error: errors[result.code] || 'Invalid or expired verification code',
          code: result.code,
          ...(result.remainingAttempts !== undefined
            ? { remainingAttempts: result.remainingAttempts }
            : {}),
        },
        { status }
      )
    }

    // ─── Action: Reset Password ────────────────────────────────────────
    if (action === 'reset') {
      if (!phone || !code || !newPassword) {
        return NextResponse.json(
          { success: false, error: 'Phone, code, and new password are required' },
          { status: 400 }
        )
      }

      if (newPassword.length < 6) {
        return NextResponse.json(
          { success: false, error: 'Password must be at least 6 characters' },
          { status: 400 }
        )
      }

      const normalizedPhone = phone.trim()

      if (!consumeVerifyAttempt(normalizedPhone)) {
        return NextResponse.json(
          { success: false, error: 'Too many attempts. Please request a new code later.' },
          { status: 429 }
        )
      }

      // المسار ذو الخطوتين: رمز تحقّق بنجاح خلال آخر 10 دقائق بنفس القيمة
      let verified = await matchesVerifiedRecord({
        phone: normalizedPhone,
        code,
        purpose: 'password_reset',
      })

      // المسار ذو الخطوة الواحدة: تحقق مباشر من رمز مفعّل
      if (!verified) {
        const fresh = await verifyOtp({ phone: normalizedPhone, code, purpose: 'password_reset' })
        if (fresh.ok) {
          verified = true
        } else if (fresh.code === 'OTP_LOCKED' || fresh.code === 'OTP_EXPIRED') {
          return NextResponse.json(
            { success: false, error: 'Verification required. Please request a new code.', code: fresh.code },
            { status: 401 }
          )
        }
      }

      if (!verified) {
        return NextResponse.json(
          { success: false, error: 'Verification required. Please verify your code first.' },
          { status: 401 }
        )
      }

      const user = await findUserByPhone(normalizedPhone)
      if (!user) {
        return NextResponse.json(
          { success: false, error: 'No account found with this phone number' },
          { status: 404 }
        )
      }

      // Hash new password
      const salt = await bcrypt.genSalt(10)
      const passwordHash = await bcrypt.hash(newPassword, salt)

      await db.user.update({
        where: { id: user.id },
        data: { passwordHash },
      })

      // إبطال أي رموز متبقية لهذا الهاتف بعد إتمام إعادة التعيين
      await db.oTPVerification.deleteMany({
        where: { phone: normalizeLibyanMobile(normalizedPhone) ?? normalizedPhone, purpose: 'password_reset' },
      })

      clearVerifyAttempts(normalizedPhone)

      return NextResponse.json({
        success: true,
        message: 'Password reset successfully',
      })
    }

    return NextResponse.json(
      { success: false, error: 'Invalid action. Use: send, verify, or reset' },
      { status: 400 }
    )
  } catch (error) {
    console.error('Error in forgot-password:', error)
    return NextResponse.json(
      { success: false, error: 'An error occurred. Please try again.' },
      { status: 500 }
    )
  }
}
