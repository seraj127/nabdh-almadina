/**
 * عميل Resala للرسائل القصيرة — جهة الخادم فقط.
 * مصدر العقد: التكامل السابق في فرع fix/p0-critical-repairs (SRC-RSL-01،
 * مستخرج من git history ومطابق لاختبارات src/lib/__tests__/resala.test.ts).
 *
 * قواعد صارمة:
 *  - لا يُستورد أبداً من Client Component، ولا يُكشف `pin` للمتصفح.
 *  - لا إعادة محاولة: رسالة فاشلة/منتهية المهلة قد تكون وصلت فعلاً.
 *  - عنوان الـ API من البيئة فقط (لا تشفير ثابت — إصلاح P1 السابق).
 */

export type ResalaErrorType =
  | 'AccountExpired' | 'InsufficientCredit' | 'BadRequest' | 'Unauthorized'
  | 'TokenExpired' | 'Forbidden' | 'NotFound' | 'InputValidation' | (string & {});

export interface ResalaErrorPayload {
  type?: ResalaErrorType;
  message?: string;
  errors?: Record<string, string[] | string>;
  [key: string]: unknown;
}

export class ResalaApiError extends Error {
  readonly status: number;
  readonly type: ResalaErrorType | 'UnknownError';
  readonly errors?: Record<string, string[] | string>;
  readonly payload: ResalaErrorPayload;

  constructor(status: number, payload: ResalaErrorPayload) {
    // المتفرّع على type المُصنّف، لا على نص الرسالة المحلي.
    super(payload.message || 'Resala request failed (HTTP ' + status + ')');
    this.name = 'ResalaApiError';
    this.status = status;
    this.type = payload.type || 'UnknownError';
    this.errors = payload.errors;
    this.payload = payload;
  }
}

export interface ResalaPinResponse {
  id: string;
  /** قيمة التحقق الحساسة — تبقى في جهة الخادم فقط. */
  pin: string;
  code: string;
  region: string;
  number: string;
  content: string;
  hit_count: number;
  created_at: string;
  updated_at: string;
  sender_name: string;
}

export interface CreatePinOptions {
  serviceName?: string;
  test?: boolean;
  length?: number;
  autofill?: boolean;
  sender?: string;
}

export interface ResalaTemplateRecord {
  phone: string;
  scheduled_at?: string;
  [placeholder: string]: string | undefined;
}

export interface SendTemplateOptions {
  smsTemplateId: string;
  records: ResalaTemplateRecord[];
  test?: boolean;
  sender?: string;
  scheduledAt?: string;
}

export interface ResalaTemplateResponse {
  is_prod: boolean;
  total_messages: number;
  total_free_messages: number;
  total_sent_free_messages: number;
  total_cost: number;
  succeeded: number;
  failed: number;
  failed_numbers: string[];
  invalid_numbers: Array<string | { phone?: string; [key: string]: unknown }>;
  sender_names: {
    libyana?: string;
    almadar?: string;
    international?: string;
    [network: string]: string | undefined;
  };
  sms_template_version: {
    id: string;
    version_number: number;
    body: string;
    status: string;
  };
}

export interface SentViewItem {
  id: string;
  code: string;
  region: string;
  number: string;
  content: string;
  source: string;
  status: string;
  pages: number;
  env: string;
  created_at: string;
  updated_at: string;
}

export interface SentViewResponse {
  data: SentViewItem[];
  meta: { total: number; per_page: number; current_page: number; last_page: number };
}

export interface SentViewOptions {
  filters?: string;
  q?: string;
  sorts?: string;
  page?: number;
  paginate?: boolean | number;
}

/** إعدادات الاتصال الصريحة — لا قراءة env داخل العميل (قابلية حقن للاختبار). */
export interface ResalaConnection {
  baseUrl: string;
  apiKey: string;
}

/**
 * يقبل أرقام 091/092/093/094 المحلية أو الدولية 21891..94.
 * يعيد الأرقام الدولية المعيارية، مثل 218910001234.
 */
export function normalizeLibyanMobile(phone: string): string | null {
  const compact = phone.replace(/[\s()-]/g, '');
  const international = compact.startsWith('+') ? compact.slice(1) : compact;
  if (/^09[1-4]\d{7}$/.test(international)) return '218' + international.slice(1);
  if (/^2189[1-4]\d{7}$/.test(international)) return international;
  return null;
}

function addOptionalQuery(
  url: URL,
  values: Record<string, string | number | boolean | undefined>
): void {
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
}

async function resalaRequest<T>(
  connection: ResalaConnection,
  path: string,
  options: {
    method: 'GET' | 'POST';
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
  }
): Promise<T> {
  const url = new URL(connection.baseUrl.replace(/\/$/, '') + path);
  addOptionalQuery(url, options.query || {});

  // لا إعادة محاولة: قد تكون الرسالة وصلت رغم فشل الاستجابة.
  const response = await fetch(url, {
    method: options.method,
    headers: {
      Authorization: 'Bearer ' + connection.apiKey,
      Accept: 'application/json',
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    cache: 'no-store',
  });

  const responseText = await response.text();
  let payload: unknown;
  try {
    payload = responseText ? JSON.parse(responseText) : {};
  } catch {
    payload = { message: 'Resala returned a non-JSON response' };
  }

  if (!response.ok) {
    const errorPayload = payload && typeof payload === 'object'
      ? payload as ResalaErrorPayload
      : { message: 'Unknown Resala error' };
    throw new ResalaApiError(response.status, errorPayload);
  }

  return payload as T;
}

/** إنشاء وإرسال رمز PIN عبر Resala. جهة الخادم فقط. */
export async function createResalaPin(
  connection: ResalaConnection,
  phone: string,
  options: CreatePinOptions = {}
): Promise<ResalaPinResponse> {
  const normalizedPhone = normalizeLibyanMobile(phone);
  if (!normalizedPhone) {
    throw new ResalaApiError(422, {
      type: 'InputValidation',
      errors: { phone: ['Phone must be a valid Libyan mobile (091/092/093/094)'] },
    });
  }

  return resalaRequest<ResalaPinResponse>(connection, '/pins', {
    method: 'POST',
    query: {
      service_name: options.serviceName,
      test: options.test,
      len: options.length,
      autofill: options.autofill,
      sender: options.sender,
    },
    body: { phone: normalizedPhone },
  });
}

/**
 * إرسال رسائل قالب (إشعارات الطلبات لاحقاً). الأرقام الصحيحة تُعمّم؛
 * الصفوف غير الصالحة تبقى ليتخطاها Resala ويعيدها في invalid_numbers.
 */
export async function sendResalaTemplate(
  connection: ResalaConnection,
  options: SendTemplateOptions
): Promise<ResalaTemplateResponse> {
  if (!options.smsTemplateId.trim()) throw new TypeError('smsTemplateId is required');
  if (options.records.length === 0) throw new TypeError('At least one template record is required');

  const records = options.records.map((record) => {
    const phone = normalizeLibyanMobile(record.phone);
    return phone ? { ...record, phone } : { ...record };
  });

  if (!records.some((record) => normalizeLibyanMobile(record.phone) !== null)) {
    throw new ResalaApiError(400, {
      type: 'BadRequest',
      message: 'A template request must contain at least one valid Libyan mobile number',
    });
  }

  return resalaRequest<ResalaTemplateResponse>(connection, '/messages/send-template', {
    method: 'POST',
    query: {
      sms_template_id: options.smsTemplateId,
      test: options.test,
      sender: options.sender,
      scheduled_at: options.scheduledAt,
    },
    body: { records },
  });
}

/** قراءة سجل الرسائل المرسلة للحساب المصادق. */
export async function getResalaSentView(
  connection: ResalaConnection,
  options: SentViewOptions = {}
): Promise<SentViewResponse> {
  return resalaRequest<SentViewResponse>(connection, '/sent-view', {
    method: 'GET',
    query: {
      filters: options.filters,
      q: options.q,
      sorts: options.sorts,
      page: options.page,
      paginate: options.paginate,
    },
  });
}
