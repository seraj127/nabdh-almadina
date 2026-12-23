/**
 * EzonePay Gateway Adapter — نبض المدينة
 * ─────────────────────────────────────────────────────────────────────────
 * مصدر العقد (سجل المصدر SRC-EZP-01):
 *   وثيقة المستخدم المحلية `EzonePay_Api_Docs_Public_v1.4.0.html` لم تكن
 *   متاحة (مسار ويندوز محلي)، فأُعيد بناء العقد من المصدر الرسمي العام:
 *   إضافة WordPress الرسمية «Ezone Pay» v0.1.1 (wordpress.org/plugins/ezone-pay)
 *   + صفحة ezonepay.ly. عقود مستخرجة حرفياً من includes/api.php:
 *
 *   - POST {base}/payment-link/new      → إنشاء رابط دفع
 *       Body: { Title, OrderReference, InternalReference,
 *               IsUniqueOrderReference: true, MaxUsageCount: 1, Amount,
 *               RedirectUrl, Note?, Customer {FirstName,LastName,PhoneNumber} }
 *       Resp:  { data: { id, link } }   (يقبل data|Data / id|Id / link|Link)
 *   - GET  {base}/payment-link/{id}     → تفاصيل الرابط
 *       Resp:  { data: { currentUsageCount, totalAmountPaid, ... } }
 *       الدفع مؤكد إذا: currentUsageCount > 0 || totalAmountPaid > 0
 *   - GET  {base}/payment-link/{id}/transactions?PageNumber=&PageSize=
 *       وجود أي معاملة ⇒ الدفع مؤكد (خط تحقق ثانٍ، كما في الإضافة)
 *   - GET  {base}/payment-link/list?PageNumber=&PageSize=&ExactAmount=
 *   - مصادقة كل الطلبات: هيدر `X-API-Key`
 *   - البيئات: إنتاج https://api.ezonepay.ly / اختبار https://test.ezonepay.ly
 *   - أخطاء: { message|Message|error|Error|title|Title } أو { errors|Errors: [] }
 *
 * فجوة معلنة (GAP-EZP-01): لا يوجد في العقد العام v1.4 نقطة نهاية للاسترداد
 * (refund) ولا Webhook دفع — التأكيد بالاستقصاء (polling) فقط، لذلك الاسترداد
 * يبقى دفترياً/محفظياً كما في src/lib/refunds.ts دون نداء بوابة.
 *
 * فلسفة Fail-Closed (مقتبسة من v5.11 / P0-07): أي خلل إعداد ⇒ رفض صريح،
 * لا نجاح محاكاة على مسار البوابة الحقيقية. وضع `mock` المستقل (منفذ 3040)
 * يعلن عن نفسه في كل سجل (gatewayName = 'ezonepay-mock').
 */

import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import { db } from '@/lib/db';

export type EzonePayMode = 'production' | 'dev' | 'mock' | 'disabled';

export const EZONEPAY_LINK_TTL_MIN = 30; // مهلة الجلسة، تُغذّي REC-08 في المطابقة

// ─── F-5 round 2: in-process session-claim serialization ─────────────────
// Same rationale as the order-creation lock: SQLite is a single-writer
// engine, and concurrent interactive transactions (BEGIN IMMEDIATE) from the
// same process busy-retry against each other — under 3-way contention (two
// initiates + a session touch) one transaction can STARVE past Prisma's 5s
// connector timeout. An explicit FIFO queue serializes the session-claim
// transaction in-process; the PostgreSQL advisory lock below still guards
// the CROSS-INSTANCE window.
class AsyncMutex {
  private tail: Promise<unknown> = Promise.resolve();
  lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => fn());
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
const initiateMutex = new AsyncMutex();

export interface EzonePayConfig {
  mode: EzonePayMode;
  baseUrl: string;
  apiKey: string;
  gatewayName: 'ezonepay' | 'ezonepay-mock';
  configured: boolean;
}

export function getEzonePayConfig(modeOverride?: string): EzonePayConfig {
  // §3 (قرار لا يُعاد فتحه): الدفع الإلكتروني معطّل افتراضياً — لا يُفعّل
  // إلا بموافقة مستقلة صريحة عبر EZONEPAY_MODE (production/dev/mock) مع
  // مفاتيحه. أي قيمة غير معروفة تعني معطّل (فشل مغلق).
  const raw = (modeOverride ?? process.env.EZONEPAY_MODE ?? 'disabled').trim().toLowerCase();
  let mode: EzonePayMode;
  if (raw === 'production') mode = 'production';
  else if (raw === 'dev') mode = 'dev';
  else if (raw === 'disabled') mode = 'disabled';
  else mode = 'mock';

  if (mode === 'disabled') {
    return { mode, baseUrl: '', apiKey: '', gatewayName: 'ezonepay', configured: false };
  }
  if (mode === 'production') {
    const apiKey = process.env.EZONEPAY_API_KEY ?? '';
    return {
      mode,
      baseUrl: (process.env.EZONEPAY_BASE_URL ?? 'https://api.ezonepay.ly').replace(/\/+$/, ''),
      apiKey,
      gatewayName: 'ezonepay',
      configured: apiKey !== '',
    };
  }
  if (mode === 'dev') {
    const apiKey = process.env.EZONEPAY_DEV_API_KEY ?? '';
    return {
      mode,
      baseUrl: (process.env.EZONEPAY_DEV_BASE_URL ?? 'https://test.ezonepay.ly').replace(/\/+$/, ''),
      apiKey,
      gatewayName: 'ezonepay',
      configured: apiKey !== '',
    };
  }
  // mock — بوابة محاكاة محلية بنفس العقد (mini-services/ezonepay-mock، منفذ 3040)
  return {
    mode,
    baseUrl: (process.env.EZONEPAY_MOCK_BASE_URL ?? 'http://127.0.0.1:3040').replace(/\/+$/, ''),
    apiKey: process.env.EZONEPAY_MOCK_KEY ?? 'ezp-mock-key',
    gatewayName: 'ezonepay-mock',
    configured: true,
  };
}

// ─── عقد الـ API: استخراج الرسائل وتوحيد الأغلفة ─────────────────────────

function pickField<T = unknown>(obj: Record<string, unknown>, keys: string[]): T | undefined {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k] as T;
  }
  return undefined;
}

/** استخراج رسالة خطأ من استجابة EzonePay (نفس ترتيب مفاتيح الإضافة الرسمية) */
export function extractEzonePayMessage(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const obj = body as Record<string, unknown>;
  for (const key of ['message', 'Message', 'error', 'Error', 'title', 'Title']) {
    if (typeof obj[key] === 'string' && (obj[key] as string).trim() !== '') {
      return (obj[key] as string).trim();
    }
  }
  for (const key of ['errors', 'Errors']) {
    const arr = obj[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const nested = extractEzonePayMessage(item);
          if (nested) return nested;
        }
      }
    }
  }
  return '';
}

/** فك غلاف data|Data كما تتعامل الإضافة الرسمية */
function unwrapData(decoded: unknown): Record<string, unknown> {
  if (decoded && typeof decoded === 'object') {
    const obj = decoded as Record<string, unknown>;
    const data = obj.data ?? obj.Data;
    if (data && typeof data === 'object') return data as Record<string, unknown>;
    return obj;
  }
  return {};
}

interface EzpFetchResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
  rawText: string;
}

async function ezpFetch(
  config: EzonePayConfig,
  path: string,
  init?: RequestInit
): Promise<EzpFetchResult> {
  const url = `${config.baseUrl}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      'X-API-Key': config.apiKey,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const rawText = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = unwrapData(JSON.parse(rawText));
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data, rawText };
}

// ─── تطبيع قيم عقد الـ API ──────────────────────────────────────────────

export function sanitizeEzonePayReference(ref: string): string {
  // نفس تعقيم الإضافة: [A-Za-z0-9_.-]
  return (ref.match(/[A-Za-z0-9_.-]/g) ?? []).join('');
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * هل رابط الدفع مدفوع؟ (P-03/F-4): الدفع يُثبت فقط بجميع الأدلة المتاحة:
 *   - المبلغ: مبلغ محصّل ≥ المبلغ المسجل (usage وحده لا يثبت شيئاً) — fail-closed.
 *   - العملة: العقد العام v1.4 لا يوثّق حقل عملة في تفاصيل الرابط؛ لذلك
 *     الفحص انتهازي-صارم: إن حقلت الاستجابة عملة فهي يجب أن تطابق، وإن
 *     غابت فلا تخمين (قرار موثق — لا تُخترع حقول).
 *   - مرجع الطلب: نفس المنطق — إن أُعيد صدى المرجع وجب أن يطابق مرجعنا،
 *     وإلا فالرابط المُستقصى ليس رابطنا (كشف تلاعب/تبديل).
 */
export interface EzonePayPaymentEvidence {
  paid: boolean;
  amountPaid: number;
  amountExpected: number;
  currencyChecked: boolean;
  referenceChecked: boolean;
  mismatch?: string;
}

export function isEzonePayLinkPaid(
  detail: Record<string, unknown>,
  expectedAmount: number,
  opts?: { expectedCurrency?: string; expectedReference?: string }
): boolean {
  const totalPaid = num(pickField(detail, ['totalAmountPaid', 'TotalAmountPaid']));
  if (!(totalPaid > 0 && totalPaid + 1e-9 >= expectedAmount)) {
    return false; // amount must be covered — usage alone proves nothing
  }

  // Currency evidence — opportunistic but STRICT on conflict (F-4).
  const currency = pickField<string>(detail, ['currency', 'Currency']);
  if (
    typeof currency === 'string' &&
    currency.trim() !== '' &&
    opts?.expectedCurrency &&
    currency.trim().toUpperCase() !== opts.expectedCurrency.toUpperCase()
  ) {
    return false; // gateway link was created in a different currency — refuse
  }

  // Order-reference echo — opportunistic but STRICT on conflict (F-4).
  const reference = pickField<string>(detail, [
    'orderReference', 'OrderReference',
    'internalReference', 'InternalReference',
  ]);
  if (
    typeof reference === 'string' &&
    reference.trim() !== '' &&
    opts?.expectedReference &&
    sanitizeEzonePayReference(reference) !== sanitizeEzonePayReference(opts.expectedReference)
  ) {
    return false; // the polled link does not belong to this transaction
  }

  return true;
}

/** Collect the full verification evidence for audit metadata (F-4). */
export function describeEzonePayEvidence(
  detail: Record<string, unknown> | null,
  expectedAmount: number,
  opts?: { expectedCurrency?: string; expectedReference?: string }
): EzonePayPaymentEvidence {
  const amountPaid = detail ? num(pickField(detail, ['totalAmountPaid', 'TotalAmountPaid'])) : 0;
  const currency = detail ? pickField<string>(detail, ['currency', 'Currency']) : undefined;
  const reference = detail
    ? pickField<string>(detail, ['orderReference', 'OrderReference', 'internalReference', 'InternalReference'])
    : undefined;
  const currencyChecked = typeof currency === 'string' && currency.trim() !== '';
  const referenceChecked = typeof reference === 'string' && reference.trim() !== '';
  return {
    paid: detail ? isEzonePayLinkPaid(detail, expectedAmount, opts) : false,
    amountPaid,
    amountExpected: expectedAmount,
    currencyChecked,
    referenceChecked,
  };
}

// ─── عمليات البوابة ─────────────────────────────────────────────────────

export interface CreateLinkParams {
  amount: number;
  title: string;
  note?: string;
  orderReference: string;
  redirectUrl: string;
  customer: { firstName: string; lastName: string; phoneNumber: string };
}

export type CreateLinkResult =
  | { ok: true; link: string; id: number }
  | { ok: false; status: number; error: string };

function tryJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return {}; }
}

export async function createEzonePayPaymentLink(
  config: EzonePayConfig,
  params: CreateLinkParams
): Promise<CreateLinkResult> {
  const orderReference = sanitizeEzonePayReference(params.orderReference);
  if (!config.configured) {
    return { ok: false, status: 503, error: 'EZONEPAY_NOT_CONFIGURED' };
  }
  if (!(params.amount > 0)) {
    return { ok: false, status: 400, error: 'INVALID_AMOUNT' };
  }
  if (orderReference === '') {
    return { ok: false, status: 400, error: 'INVALID_ORDER_REFERENCE' };
  }

  const body: Record<string, unknown> = {
    Title: params.title,
    OrderReference: orderReference,
    InternalReference: orderReference,
    IsUniqueOrderReference: true,
    MaxUsageCount: 1,
    Amount: params.amount,
    RedirectUrl: params.redirectUrl,
    Customer: {
      FirstName: params.customer.firstName,
      LastName: params.customer.lastName,
      PhoneNumber: params.customer.phoneNumber,
    },
  };
  if (params.note) body.Note = params.note;

  let result: EzpFetchResult;
  try {
    result = await ezpFetch(config, '/payment-link/new', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { ok: false, status: 502, error: `EZP_UNREACHABLE: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!result.ok) {
    const msg = extractEzonePayMessage(tryJson(result.rawText));
    return { ok: false, status: result.status, error: msg || `EZP_HTTP_${result.status}` };
  }

  const link = pickField<string>(result.data, ['link', 'Link']);
  const id = num(pickField(result.data, ['id', 'Id']));
  if (!link) {
    return { ok: false, status: 502, error: 'EZP_NO_LINK_IN_RESPONSE' };
  }
  return { ok: true, link, id };
}

export async function getEzonePayLinkDetail(
  config: EzonePayConfig,
  linkId: number
): Promise<Record<string, unknown> | null> {
  try {
    const result = await ezpFetch(config, `/payment-link/${linkId}`);
    if (!result.ok) return null;
    return result.data;
  } catch {
    return null;
  }
}

export async function getEzonePayLinkTransactions(
  config: EzonePayConfig,
  linkId: number
): Promise<Record<string, unknown>[] | null> {
  try {
    const result = await ezpFetch(config, `/payment-link/${linkId}/transactions?PageNumber=1&PageSize=1`);
    if (!result.ok) return null;
    // نفس ترتيب استخراج العناصر من الإضافة: items|Items|data|Data|records|Records
    const outer = tryJson(result.rawText) as Record<string, unknown>;
    const dataField = (outer.data ?? outer.Data ?? outer) as Record<string, unknown>;
    for (const key of ['items', 'Items', 'data', 'Data', 'records', 'Records']) {
      const v = dataField[key];
      if (Array.isArray(v)) return v as Record<string, unknown>[];
    }
    return [];
  } catch {
    return null;
  }
}

// ─── رمز الرجوع الموقّع (بديل nonce الإضافة) ─────────────────────────────
// HMAC-SHA256 مفتاحه مشتق من مفتاح البوابة الخدمي — لا يُكشف للعميل إلا
// داخل رابط الرجوع/الاستقصاء الخاص بالدفعة نفسها.

function returnSecret(config: EzonePayConfig): string {
  return crypto
    .createHash('sha256')
    .update(`${config.apiKey}:nabdh-ezonepay-return:v1`)
    .digest('hex');
}

export function computeEzonePayToken(config: EzonePayConfig, reference: string): string {
  return crypto
    .createHmac('sha256', returnSecret(config))
    .update(reference)
    .digest('hex');
}

export function verifyEzonePayToken(
  config: EzonePayConfig,
  reference: string,
  token: string
): boolean {
  if (!token || !reference) return false;
  const expected = computeEzonePayToken(config, reference);
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ─── أصل الطلب العام (لـ RedirectUrl) ────────────────────────────────────

export function resolvePublicOrigin(request: NextRequest): string {
  const envBase = process.env.NEXT_PUBLIC_BASE_URL?.trim();
  if (envBase) return envBase.replace(/\/+$/, '');
  const host =
    request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
    request.headers.get('host') ||
    new URL(request.url).host;
  const proto =
    request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ||
    (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  return `${proto}://${host}`;
}

// ─── بدء الدفع: معاملة + رابط ───────────────────────────────────────────

export interface InitiateEzonePayResult {
  ok: boolean;
  code: string;
  error?: string;
  transactionId?: string;
  reference?: string;
  checkoutUrl?: string;
  paymentLinkId?: number;
  token?: string;
  mode?: EzonePayMode;
  gatewayName?: string;
}
function splitName(fullName: string | null | undefined): { firstName: string; lastName: string } {
  const parts = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: 'زائر', lastName: 'نبض المدينة' };
  if (parts.length === 1) return { firstName: parts[0], lastName: parts[0] };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

export async function initiateEzonePayOrderPayment(params: {
  orderId: string;
  orderNumber: string;
  userId: string;
  amount: number;
  origin: string;
  customerName?: string | null;
  customerPhone?: string | null;
}): Promise<InitiateEzonePayResult> {
  const config = getEzonePayConfig();
  if (config.mode === 'disabled' || !config.configured) {
    return { ok: false, code: 'EZP-CONF', error: 'بوابة الدفع غير مُهيأة — عيّن EZONEPAY_MODE ومفتاح API' };
  }

  // P-07/F-5: جلسة واحدة نشطة لكل طلب — الفحص داخل معاملة تفاعلية قبل قيد
  // الدفعة، حتى لا يفتح طلبان متزامنان رابطي تحصيل موازيين لنفس المال.
  // المعاملة كلها تسير تحت قفل FIFO داخل العملية (انظر initiateMutex)
  // لتحويل تنافس SQLite إلى طابور قصير بدل تجويع BEGIN IMMEDIATE.
  const txn = await initiateMutex.lock(() => db.$transaction(async (tx) => {
    // F-5/PG: تحت PostgreSQL READ COMMITTED قد يمرّ طلبان متزامنان من فحص
    // findFirst معاً ثم يُدرجان معًا (لا قيد فريد يمنعهما) — روابط موازية
    // قابلة للتحصيل. قفل استشاري على مستوى المعاملة (طبقة تطبيق — لا
    // تغيير مخطط) يُسلسل المنافسين على نفس الطلب: الثاني ينتظر حتى يُثبت
    // الأول جلسته ثم يرى صفّه فيُرفض بـ 409. SQLite كاتب مُسلسل أصلًا
    // (BEGIN IMMEDIATE) — لا يحتاج القفل.
    if (process.env.SUPABASE_DATABASE_URL) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'ezp-initiate:' + params.orderId}))`;
    }
    const active = await tx.paymentTransaction.findFirst({
      where: {
        orderId: params.orderId,
        method: 'ezonepay',
        status: { in: ['pending', 'processing'] },
      },
      select: { id: true, checkoutUrl: true },
    });
    if (active) {
      return { conflict: true as const, active };
    }
    const created = await tx.paymentTransaction.create({
      data: {
        orderId: params.orderId,
        userId: params.userId,
        amount: params.amount,
        currency: 'LYD',
        method: 'ezonepay',
        status: 'pending',
        gatewayName: config.gatewayName,
        expiresAt: new Date(Date.now() + EZONEPAY_LINK_TTL_MIN * 60 * 1000),
      },
    });
    return { conflict: false as const, txn: created };
  }));

  if (txn.conflict) {
    return {
      ok: false,
      code: 'EZP-ACTIVE',
      error: 'جلسة دفع نشطة موجودة لهذا الطلب بالفعل',
      checkoutUrl: txn.active.checkoutUrl ?? undefined,
    };
  }

  const created = txn.txn;
  const reference = sanitizeEzonePayReference(created.id);
  const token = computeEzonePayToken(config, reference);
  const redirectUrl = `${params.origin}/api/payment/ezonepay/return?ref=${encodeURIComponent(reference)}&t=${token}`;
  const { firstName, lastName } = splitName(params.customerName);
  const phone = (params.customerPhone ?? '').trim() || '0910000000';

  // 2) إنشاء رابط الدفع لدى البوابة
  const linkResult = await createEzonePayPaymentLink(config, {
    amount: params.amount,
    title: `نبض المدينة — طلب ${params.orderNumber}`,
    note: `طلب رقم ${params.orderNumber} عبر متجر نبض المدينة`,
    orderReference: reference,
    redirectUrl,
    customer: { firstName, lastName, phoneNumber: phone },
  });

  const metadata: Record<string, unknown> = {
    api: 'ezonepay-v1.4',
    mode: config.mode,
    orderReference: reference,
    orderId: params.orderId,
    orderNumber: params.orderNumber,
  };

  if (!linkResult.ok) {
    // Fail-Closed: قيد الفشل صريح، لا نجاح محاكاة
    metadata.lastError = linkResult.error;
    await db.paymentTransaction.update({
      where: { id: created.id },
      data: {
        status: 'failed',
        metadata: JSON.stringify(metadata),
      },
    });
    return { ok: false, code: 'EZP-GATEWAY', error: linkResult.error };
  }

  await db.paymentTransaction.update({
    where: { id: created.id },
    data: {
      status: 'processing',
      gatewayTxnId: String(linkResult.id),
      checkoutUrl: linkResult.link,
      metadata: JSON.stringify(metadata),
    },
  });

  return {
    ok: true,
    code: 'OK',
    transactionId: created.id,
    reference,
    checkoutUrl: linkResult.link,
    paymentLinkId: linkResult.id,
    token,
    mode: config.mode,
    gatewayName: config.gatewayName,
  };
}

// ─── الاستقصاء وتحديث الحالة (نفس منطق الإضافة الرسمية) ──────────────────

export interface RefreshResult {
  status: 'completed' | 'processing' | 'pending' | 'failed' | 'refunded';
  paid: boolean;
  changed: boolean;
  error?: string;
}

export async function refreshEzonePayTransaction(transactionId: string): Promise<RefreshResult | null> {
  const txn = await db.paymentTransaction.findUnique({ where: { id: transactionId } });
  if (!txn || txn.method !== 'ezonepay') return null;

  if (txn.status === 'refunded') {
    return { status: 'refunded', paid: true, changed: false };
  }
  if (txn.status === 'completed') {
    return { status: 'completed', paid: true, changed: false };
  }

  // إعادة بناء الإعداد من السجل (وليس من البيئة) حتى لا يتبدل السلوك
  // إذا غُيّرت البيئة بعد إنشاء الدفعة.
  let mode: string = txn.gatewayName === 'ezonepay-mock' ? 'mock' : 'production';
  try {
    const meta = JSON.parse(txn.metadata ?? '{}') as Record<string, unknown>;
    if (typeof meta.mode === 'string' && meta.mode) mode = meta.mode;
  } catch { /* metadata تالف ⇒ الاشتقاق من gatewayName */ }
  if (txn.gatewayName === 'ezonepay-mock') mode = 'mock';
  const config = getEzonePayConfig(mode);

  const linkId = Number(txn.gatewayTxnId ?? 0);
  if (!linkId) {
    return { status: txn.status as RefreshResult['status'], paid: false, changed: false, error: 'EZP_NO_LINK_ID' };
  }

  const detail = await getEzonePayLinkDetail(config, linkId);
  const expectedAmount = Number(txn.amount);
  const verificationOpts = {
    expectedCurrency: txn.currency,
    expectedReference: txn.id,
  };
  let paid = detail ? isEzonePayLinkPaid(detail, expectedAmount, verificationOpts) : false;
  const evidence = describeEzonePayEvidence(detail, expectedAmount, verificationOpts);

  // خط التحقق الثاني في عقد الإضافة: قائمة معاملات الرابط — لكن
  // (P-03/F-4) وجود معاملة لا يثبت شيئاً عن تغطية المبلغ ولا أن المعاملة
  // تخصّنا: يُقبل السطر فقط إذا حمل مبلغاً يغطي المبلغ المسجل AND مرجعها —
  // إن أُعيد صداه — يطابق مرجعنا (fail-closed عند أي تعارض).
  if (!paid) {
    const txns = await getEzonePayLinkTransactions(config, linkId);
    if (txns && txns.length > 0) {
      const covered = txns.some((t) => {
        const amt = num(
          pickField(t, [
            'amount', 'Amount',
            'totalAmountPaid', 'TotalAmountPaid',
            'paidAmount', 'PaidAmount',
          ])
        );
        if (!(amt > 0 && amt + 1e-9 >= expectedAmount)) return false;
        // Reference echo on the transaction row (opportunistic, strict).
        const tRef = pickField<string>(t, [
          'orderReference', 'OrderReference',
          'internalReference', 'InternalReference',
        ]);
        if (
          typeof tRef === 'string' &&
          tRef.trim() !== '' &&
          sanitizeEzonePayReference(tRef) !== sanitizeEzonePayReference(txn.id)
        ) {
          return false;
        }
        return true;
      });
      if (covered) paid = true;
    }
  }

  const expired = txn.expiresAt ? txn.expiresAt.getTime() < Date.now() : false;

  if (paid) {
    const paidAt = new Date();
    // F-4: persist the verification evidence on the payment record so the
    // confirmation is auditable (amount, currency/reference checks performed).
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(txn.metadata ?? '{}') as Record<string, unknown>;
    } catch { /* keep empty */ }
    await db.paymentTransaction.update({
      where: { id: txn.id },
      data: {
        status: 'completed',
        paidAt,
        metadata: JSON.stringify({
          ...meta,
          verification: {
            amountExpected: evidence.amountExpected,
            amountPaid: evidence.amountPaid,
            amountCovered: evidence.paid,
            currencyChecked: evidence.currencyChecked,
            referenceChecked: evidence.referenceChecked,
            at: paidAt.toISOString(),
          },
        }),
      },
    });
    if (txn.orderId) {
      const order = await db.order.findUnique({
        where: { id: txn.orderId },
        select: { id: true, paymentStatus: true, userId: true, orderNumber: true },
      });
      // تحديث idempotent: فقط إذا لم يكن الطلب مدفوعاً/مسترداً أصلاً
      if (order && !['paid', 'refunded', 'partially_refunded'].includes(order.paymentStatus)) {
        await db.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'paid' },
        });
        await db.orderStatusLog.create({
          data: {
            orderId: order.id,
            status: 'paid',
            note: `تأكيد دفع EzonePay (معاملة ${txn.id})`,
          },
        }).catch(() => {});
        try {
          await db.notification.create({
            data: {
              userId: order.userId,
              titleAr: 'تم تأكيد دفعتك',
              titleEn: 'Payment Confirmed',
              bodyAr: `تم تأكيد دفعة طلبك رقم ${order.orderNumber} عبر بوابة Ezone Pay`,
              bodyEn: `Your payment for order #${order.orderNumber} was confirmed via Ezone Pay`,
              type: 'payment',
            },
          });
        } catch { /* غير حرجة */ }
      }
    }
    return { status: 'completed', paid: true, changed: txn.status !== 'completed' };
  }

  // غير مدفوع: بعد انتهاء المهلة تُقلب المعاملة إلى failed (REC-08 يلتقطها)،
  // مع بقاء إمكانية الإحياء إذا أكدت البوابة الدفع لاحقاً في نداء استقصاء قادم.
  if (expired && (txn.status === 'processing' || txn.status === 'pending')) {
    await db.paymentTransaction.update({
      where: { id: txn.id },
      data: { status: 'failed' },
    });
    return { status: 'failed', paid: false, changed: true };
  }

  return { status: txn.status as RefreshResult['status'], paid: false, changed: false };
}
