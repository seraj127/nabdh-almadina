/**
 * خدمة OTP الموحدة — «نبض المدينة».
 *
 * التصميم (مطابق لعُرف فرع fix مع تشديد):
 *  - التخزين: عمود code يحوي «purpose:HMAC-SHA256(pin)» — لا يُخزّن الرمز نصاً أبداً
 *    (العقد السابق كان يخزّن النص الصريح في مسار نسيان كلمة المرور — أُغلق).
 *  - التوليد والإرسال: مزوّد SMS (Resala أو المحاكاة) يولّد الرمز ويرسله ويعيد
 *    قيمة التحقق pin — نهشّمها فوراً ولا تغادر الخادم.
 *  - حدود: تهدئة 60 ثانية بين طلبات نفس الهاتف/الغرض، سقف 5 رسائل/ساعة،
 *    صلاحية 5 دقائق، 5 محاولات تحقق كحد أقصى ثم حرق الرمز.
 *  - إغلاق آمن: بلا قناة SMS مهيأة يُرفض الطلب بنيوياً — لا مسار «نجاح صامت».
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { db } from '@/lib/db';
import { normalizeLibyanMobile } from '@/lib/sms/resala';
import { sendOtpPin, getSmsStatus } from '@/lib/sms';

export const OTP_PURPOSES = ['phone_verify', 'password_reset'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

export const OTP_TTL_MIN = intEnv('OTP_TTL_MIN', 5);           // صلاحية الرمز (دقائق)
export const OTP_COOLDOWN_SEC = intEnv('OTP_COOLDOWN_SEC', 60); // تهدئة بين الطلبات
export const OTP_HOURLY_LIMIT = intEnv('OTP_HOURLY_LIMIT', 5);  // سقف رسائل/ساعة/هاتف+غرض
export const OTP_MAX_ATTEMPTS = intEnv('OTP_MAX_ATTEMPTS', 5);  // محاولات تحقق قبل الحرق

function intEnv(name: string, fallback: number): number {
  const raw = parseInt(process.env[name] || '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** مفتاح HMAC: OTP_SECRET إن حُدد، وإلا اشتقاق إلزامي من JWT_SECRET (لا مفتاح فارغ أبداً). */
function getOtpKey(): Buffer {
  const explicit = process.env.OTP_SECRET?.trim();
  if (explicit && explicit.length >= 32) {
    return Buffer.from(explicit, 'utf8');
  }
  const jwt = process.env.JWT_SECRET?.trim();
  if (jwt && jwt.length >= 32) {
    return createHmac('sha256', 'nabdh-otp-v1').update(jwt).digest();
  }
  // مستحيل عملياً (التشغيل يفرض JWT_SECRET) — لكن الإغلاق الآمن يمنع مفتاحاً فارغاً:
  throw new Error('OTP_SECRET (>=32) أو JWT_SECRET (>=32) مطلوب لتشغيل OTP');
}

function hashPin(purpose: OtpPurpose, pin: string): string {
  return `${purpose}:${createHmac('sha256', getOtpKey()).update(pin).digest('hex')}`;
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isOtpPurpose(value: unknown): value is OtpPurpose {
  return typeof value === 'string' && (OTP_PURPOSES as readonly string[]).includes(value);
}

// ─── النتائج المصنّفة ──────────────────────────────────────────

export interface OtpRequestSuccess {
  ok: true;
  expiresAt: Date;
  /** صدى تطوير فقط: SMS_MODE=mock و NODE_ENV!=production — للاختبار المحلي. */
  devCode?: string;
}
export interface OtpRequestFailure {
  ok: false;
  code:
    | 'OTP_INVALID_PHONE'
    | 'OTP_COOLDOWN'        // تهدئة — أعد المحاولة بعد retryAfterSec
    | 'OTP_RATE_LIMITED'    // تجاوز سقف الساعة
    | 'SMS_NOT_CONFIGURED'  // الإغلاق الآمن
    | 'SMS_INVALID_PHONE'   // المزوّد رفض صيغة الرقم (422 InputValidation)
    | 'SMS_PROVIDER_REJECTED'
    | 'SMS_PROVIDER_UNREACHABLE';
  retryAfterSec?: number;
  smsMode?: string;
  detail?: string;
}

export interface OtpVerifySuccess { ok: true }
export interface OtpVerifyFailure {
  ok: false;
  code: 'OTP_INVALID_PHONE' | 'OTP_NOT_FOUND' | 'OTP_EXPIRED' | 'OTP_LOCKED' | 'OTP_INVALID';
  remainingAttempts?: number;
}

// ─── طلب رمز ──────────────────────────────────────────────────

export async function requestOtp(params: {
  phone: string;
  purpose: OtpPurpose;
  userId?: string;
}): Promise<OtpRequestSuccess | OtpRequestFailure> {
  const normalized = normalizeLibyanMobile(params.phone);
  if (!normalized) return { ok: false, code: 'OTP_INVALID_PHONE' };

  const now = new Date();

  // 1) التهدئة بين طلبات نفس الهاتف+الغرض
  const recent = await db.oTPVerification.findFirst({
    where: {
      phone: normalized,
      purpose: params.purpose,
      consumedAt: null,
      createdAt: { gte: new Date(now.getTime() - OTP_COOLDOWN_SEC * 1000) },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (recent) {
    const elapsedSec = Math.floor((now.getTime() - recent.createdAt.getTime()) / 1000);
    return {
      ok: false,
      code: 'OTP_COOLDOWN',
      retryAfterSec: Math.max(1, OTP_COOLDOWN_SEC - elapsedSec),
    };
  }

  // 2) سقف الساعة لكل هاتف+غرض
  const hourlyCount = await db.oTPVerification.count({
    where: {
      phone: normalized,
      purpose: params.purpose,
      createdAt: { gte: new Date(now.getTime() - 60 * 60 * 1000) },
    },
  });
  if (hourlyCount >= OTP_HOURLY_LIMIT) {
    return { ok: false, code: 'OTP_RATE_LIMITED' };
  }

  // 3) الإرسال عبر المزوّد (التوليد عند المزوّد) — إغلاق آمن عند الفشل
  const sent = await sendOtpPin({
    phone: normalized,
    purpose: params.purpose,
    userId: params.userId,
  });
  if (!sent.ok) {
    return {
      ok: false,
      code: sent.code,
      smsMode: getSmsStatus().mode,
      detail: sent.detail,
    };
  }

  // 4) تخزين الهاش وإبطال ما سبقه
  const expiresAt = new Date(now.getTime() + OTP_TTL_MIN * 60 * 1000);
  try {
    await db.$transaction([
      db.oTPVerification.deleteMany({
        where: { phone: normalized, purpose: params.purpose, consumedAt: null },
      }),
      db.oTPVerification.create({
        data: {
          phone: normalized,
          purpose: params.purpose,
          code: hashPin(params.purpose, sent.pin),
          expiresAt,
        },
      }),
    ]);
  } catch (error) {
    // الرسالة أُرسلت لكن التخزين فشل: الرمز غير قابل للتحقق — سجل وحالة فشل صريحة.
    console.error('[OTP_STORE]', error);
    return { ok: false, code: 'SMS_PROVIDER_REJECTED', detail: 'otp-store-failed' };
  }

  const result: OtpRequestSuccess = { ok: true, expiresAt };
  const isDevEcho = getSmsStatus().mode === 'mock'
    && process.env.NODE_ENV !== 'production'
    && process.env.OTP_DEV_ECHO !== 'false';
  if (isDevEcho) {
    // بيئة المحاكاة المحلية فقط — تسهيل الاختبار الآلي دون فتح صندوق المحاكاة.
    result.devCode = sent.pin;
  }
  return result;
}

// ─── تحقق رمز ──────────────────────────────────────────────────

export async function verifyOtp(params: {
  phone: string;
  code: string;
  purpose: OtpPurpose;
}): Promise<OtpVerifySuccess | OtpVerifyFailure> {
  const normalized = normalizeLibyanMobile(params.phone);
  if (!normalized) return { ok: false, code: 'OTP_INVALID_PHONE' };

  const rawCode = (params.code || '').replace(/\D/g, '');
  if (rawCode.length < 4 || rawCode.length > 10) {
    return { ok: false, code: 'OTP_INVALID' };
  }

  const record = await db.oTPVerification.findFirst({
    where: { phone: normalized, purpose: params.purpose, consumedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!record) return { ok: false, code: 'OTP_NOT_FOUND' };

  const now = new Date();

  if (record.expiresAt < now) {
    await db.oTPVerification.update({ where: { id: record.id }, data: { consumedAt: now } });
    return { ok: false, code: 'OTP_EXPIRED' };
  }

  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    await db.oTPVerification.update({ where: { id: record.id }, data: { consumedAt: now } });
    return { ok: false, code: 'OTP_LOCKED' };
  }

  const matches = safeEqualHex(hashPin(params.purpose, rawCode), record.code);
  if (!matches) {
    const attempts = record.attempts + 1;
    const burned = attempts >= OTP_MAX_ATTEMPTS;
    await db.oTPVerification.update({
      where: { id: record.id },
      data: { attempts, ...(burned ? { consumedAt: now } : {}) },
    });
    return { ok: false, code: 'OTP_INVALID', remainingAttempts: Math.max(0, OTP_MAX_ATTEMPTS - attempts) };
  }

  // نجاح: استهلاك + تنظيف بقية الرموز المعلّقة نفسها
  await db.$transaction([
    db.oTPVerification.update({
      where: { id: record.id },
      data: { verified: true, consumedAt: now },
    }),
    db.oTPVerification.deleteMany({
      where: {
        phone: normalized,
        purpose: params.purpose,
        consumedAt: null,
        id: { not: record.id },
      },
    }),
  ]);

  return { ok: true };
}

/**
 * نافذة ما بعد التحقق (خطوة إعادة التعيين الثانية): هل وُجد رمز
 * تحققّ بنجاح خلال آخر windowMin دقيقة **ونفس** الرمز المُدخل يطابقه؟
 * يسمح بمسار «تحقق ثم أعد التعيين» دون إعادة استخدام مفتوح.
 */
export async function matchesVerifiedRecord(params: {
  phone: string;
  code: string;
  purpose: OtpPurpose;
  windowMin?: number;
}): Promise<boolean> {
  const normalized = normalizeLibyanMobile(params.phone);
  if (!normalized) return false;

  const rawCode = (params.code || '').replace(/\D/g, '');
  if (rawCode.length < 4) return false;

  const windowMin = params.windowMin ?? 10;
  const record = await db.oTPVerification.findFirst({
    where: {
      phone: normalized,
      purpose: params.purpose,
      verified: true,
      consumedAt: { gte: new Date(Date.now() - windowMin * 60 * 1000) },
    },
    orderBy: { consumedAt: 'desc' },
  });
  if (!record) return false;

  return safeEqualHex(hashPin(params.purpose, rawCode), record.code);
}
