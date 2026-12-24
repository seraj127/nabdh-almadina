import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin } from '@/lib/auth-utils';
import { getEzonePayConfig } from '@/lib/payments/ezonepay';
import { getSmsStatus } from '@/lib/sms';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// GET /api/admin/integrations — حالة تكاملات المنصة (قراءة فقط)
//
// يعرض جهوزية: بوابة الدفع (ezonepay)، الرسائل القصيرة (Resala/محاكاة)،
// وOTP — مع أسماء متغيرات البيئة الناقصة فقط (لا قيم أسرار أبداً).
// ═══════════════════════════════════════════════════════════════════════

export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    // ── بوابة الدفع ──
    const pay = getEzonePayConfig();
    const paymentMissing: string[] = [];
    if (pay.mode === 'disabled') {
      paymentMissing.push('EZONEPAY_MODE');
    } else if (pay.mode === 'production' && !pay.configured) {
      paymentMissing.push('EZONEPAY_API_KEY');
    } else if (pay.mode === 'dev' && !pay.configured) {
      paymentMissing.push('EZONEPAY_DEV_API_KEY');
    }

    // ── الرسائل القصيرة ──
    const sms = getSmsStatus();

    // ── OTP: سرّ الهاش ──
    const otpSecretOk = (process.env.OTP_SECRET && process.env.OTP_SECRET.length >= 32)
      || (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32);
    const otpMissing: string[] = [];
    if (!otpSecretOk) otpMissing.push('OTP_SECRET (أو JWT_SECRET) ≥32 حرفاً');
    if (sms.mode === 'disabled') otpMissing.push('SMS_MODE');

    // ── إحصاءات الرسائل (آخر 24 ساعة) ──
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [smsSent, smsFailed] = await Promise.all([
      db.smsMessage.count({ where: { status: 'sent', createdAt: { gte: since } } }),
      db.smsMessage.count({ where: { status: 'failed', createdAt: { gte: since } } }),
    ]);

    return NextResponse.json({
      payment: {
        gateway: pay.gatewayName,
        mode: pay.mode,
        configured: pay.configured,
        missingEnv: paymentMissing,
      },
      sms: {
        provider: sms.provider,
        mode: sms.mode,
        configured: sms.configured,
        missingEnv: sms.missingEnv,
      },
      otp: {
        delivery: sms.mode === 'disabled' ? 'disabled' : sms.mode,
        configured: otpSecretOk && sms.configured,
        missingEnv: otpMissing,
      },
      smsStats: { sent24h: smsSent, failed24h: smsFailed },
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[ADMIN_INTEGRATIONS]', error);
    return NextResponse.json(
      { error: 'Failed to fetch integrations status' },
      { status: 500 }
    );
  }
}
