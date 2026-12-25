/**
 * طبقة SMS الموحدة — «نبض المدينة».
 *
 * الأوضاع (SMS_MODE):
 *  - disabled (افتراضي): إغلاق آمن — أي طلب OTP/رسالة يُرفض بنيوياً (503).
 *  - mock:    محاكاة محلية عبر mini-services/sms-mock (منفذ 3050)
 *             بنفس عقد Resala — للتطوير والاختبار بلا مفاتيح.
 *  - live:    Resala الإنتاجية — يتطلب RESALA_API_BASE_URL + RESALA_API_KEY.
 *
 * قواعد صارمة:
 *  - pin/الرمز لا يغادر جهة الخادم أبداً ولا يُسجَّل في SmsMessage.
 *  - سجل تدقيق SmsMessage لكل محاولة إرسال (نجاح أو فشل) — القالب فقط دون محتوى.
 *  - لا إعادة محاولة على مستوى الشبكة (العقد: رسالة فاشلة قد تكون وصلت).
 */

import { db } from '@/lib/db';
import {
  createResalaPin,
  sendResalaTemplate,
  normalizeLibyanMobile,
  ResalaApiError,
  type ResalaConnection,
  type ResalaPinResponse,
  type ResalaTemplateResponse,
  type SendTemplateOptions,
} from './resala';

export type SmsMode = 'disabled' | 'mock' | 'live';

export interface SmsStatus {
  mode: SmsMode;
  provider: 'none' | 'resala' | 'resala-mock';
  configured: boolean;
  missingEnv: string[];
}

/** قراءة وضع SMS من البيئة — بلا قراءة env خارج هذه الدالة. */
export function getSmsMode(): SmsMode {
  const raw = (process.env.SMS_MODE || 'disabled').trim().toLowerCase();
  if (raw === 'live' || raw === 'mock') return raw;
  return 'disabled';
}

function getSmsConnection(): { connection: ResalaConnection | null; missing: string[] } {
  const mode = getSmsMode();
  if (mode === 'live') {
    const missing: string[] = [];
    const baseUrl = process.env.RESALA_API_BASE_URL?.trim();
    const apiKey = process.env.RESALA_API_KEY?.trim();
    if (!baseUrl) missing.push('RESALA_API_BASE_URL');
    if (!apiKey) missing.push('RESALA_API_KEY');
    else if (!apiKey.startsWith('rsl_')) missing.push('RESALA_API_KEY (يجب أن يبدأ بـ rsl_)');
    if (missing.length > 0) return { connection: null, missing };
    return { connection: { baseUrl: baseUrl!, apiKey: apiKey! }, missing: [] };
  }
  if (mode === 'mock') {
    // المحاكاة: قيم افتراضية معلنة للتطوير المحلي فقط — لا أسرار.
    return {
      connection: {
        baseUrl: process.env.SMS_MOCK_BASE_URL?.trim() || 'http://127.0.0.1:3050',
        apiKey: process.env.SMS_MOCK_KEY?.trim() || 'rsl-mock-key',
      },
      missing: [],
    };
  }
  return { connection: null, missing: ['SMS_MODE'] };
}

/** حالة التهيئة — تُستخدم في /api/admin/integrations وفي الإغلاق الآمن. */
export function getSmsStatus(): SmsStatus {
  const mode = getSmsMode();
  const { connection, missing } = getSmsConnection();
  return {
    mode,
    provider: mode === 'live' ? 'resala' : mode === 'mock' ? 'resala-mock' : 'none',
    configured: mode !== 'disabled' && connection !== null,
    missingEnv: mode === 'disabled' ? ['SMS_MODE'] : missing,
  };
}

async function auditSms(params: {
  phone: string;
  purpose: string;
  status: 'sent' | 'failed';
  providerId?: string;
  template?: string;
  error?: string;
  userId?: string;
}): Promise<void> {
  try {
    await db.smsMessage.create({
      data: {
        phone: params.phone,
        purpose: params.purpose,
        provider: getSmsMode() === 'live' ? 'resala' : getSmsMode() === 'mock' ? 'mock' : 'none',
        mode: getSmsMode(),
        status: params.status,
        providerId: params.providerId ?? null,
        template: params.template ?? null,
        error: params.error ? String(params.error).slice(0, 500) : null,
        userId: params.userId ?? null,
      },
    });
  } catch (auditError) {
    // فشل التدقيق لا يمنع المسار الوظيفي، لكنه يُسجَّل في سجل الخادم.
    console.error('[SMS_AUDIT]', auditError);
  }
}

export interface SendOtpResult {
  ok: true;
  /** قيمة التحقق الحساسة — تُستهلك في جهة الخادم فقط (تُهشم فوراً). */
  pin: string;
  providerId: string | null;
}

export interface SendOtpFailure {
  ok: false;
  code:
    | 'SMS_NOT_CONFIGURED'     // الإغلاق الآمن: SMS_MODE=disabled أو نقص env
    | 'SMS_INVALID_PHONE'      // ليس رقماً ليبياً صالحاً 09[1-4]
    | 'SMS_PROVIDER_REJECTED'  // المزوّد رفض (رصيد/حساب/مدخلات)
    | 'SMS_PROVIDER_UNREACHABLE'; // شبكة/مهلة
  detail?: string;
}

/**
 * إرسال رمز OTP عبر منتج PIN لدى المزوّد.
 * المزوّد يولّد الرمز ويرسله ويعيد لنا `pin` — نهشّمه فوراً ولا نمرّره لأي عميل.
 */
export async function sendOtpPin(params: {
  phone: string;
  purpose: string;
  userId?: string;
  serviceName?: string;
  length?: number;
}): Promise<SendOtpResult | SendOtpFailure> {
  const normalized = normalizeLibyanMobile(params.phone);
  if (!normalized) {
    return { ok: false, code: 'SMS_INVALID_PHONE' };
  }

  const { connection } = getSmsConnection();
  if (!connection) {
    // إغلاق آمن: لا توليد رموز بلا قناة إرسال فعلية.
    await auditSms({ phone: normalized, purpose: params.purpose, status: 'failed', template: 'pin', error: 'SMS_NOT_CONFIGURED', userId: params.userId });
    return { ok: false, code: 'SMS_NOT_CONFIGURED' };
  }

  try {
    const pinResponse: ResalaPinResponse = await createResalaPin(connection, normalized, {
      serviceName: params.serviceName ?? `nabdh-${params.purpose}`,
      length: params.length ?? 6,
    });

    await auditSms({
      phone: normalized,
      purpose: params.purpose,
      status: 'sent',
      providerId: pinResponse.id,
      template: 'pin',
      userId: params.userId,
    });

    return { ok: true, pin: pinResponse.pin, providerId: pinResponse.id ?? null };
  } catch (error) {
    const detail = error instanceof ResalaApiError
      ? `HTTP ${error.status} (${error.type})`
      : error instanceof Error ? error.message : String(error);

    await auditSms({
      phone: normalized,
      purpose: params.purpose,
      status: 'failed',
      template: 'pin',
      error: detail,
      userId: params.userId,
    });

    if (error instanceof ResalaApiError) {
      if (error.status === 422 || error.type === 'InputValidation') {
        return { ok: false, code: 'SMS_INVALID_PHONE', detail };
      }
      return { ok: false, code: 'SMS_PROVIDER_REJECTED', detail };
    }
    return { ok: false, code: 'SMS_PROVIDER_UNREACHABLE', detail };
  }
}

/**
 * إرسال رسالة قالب (لإشعارات الطلبات مستقبلاً) — نفس عقد المزوّد.
 * متاح الآن كبنية جاهزة؛ الاستدعاءات التشغيلية تُربط عند تفعيل قوالب Resala.
 */
export async function sendTemplateSms(params: {
  purpose: string;
  options: SendTemplateOptions;
  userId?: string;
}): Promise<{ ok: true; response: ResalaTemplateResponse } | SendOtpFailure> {
  const { connection } = getSmsConnection();
  if (!connection) {
    return { ok: false, code: 'SMS_NOT_CONFIGURED' };
  }

  try {
    const response = await sendResalaTemplate(connection, params.options);
    const firstPhone = normalizeLibyanMobile(params.options.records[0]?.phone || '') || 'unknown';
    await auditSms({
      phone: firstPhone,
      purpose: params.purpose,
      status: response.failed === 0 && response.succeeded > 0 ? 'sent' : 'failed',
      template: params.options.smsTemplateId,
      error: response.failed > 0 ? `failed=${response.failed}` : undefined,
      userId: params.userId,
    });
    return { ok: true, response };
  } catch (error) {
    const detail = error instanceof ResalaApiError
      ? `HTTP ${error.status} (${error.type})`
      : error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'SMS_PROVIDER_REJECTED', detail };
  }
}
