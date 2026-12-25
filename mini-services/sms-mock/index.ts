/**
 * sms-mock — محاكاة مزوّد Resala للرسائل القصيرة (mini-service، منفذ 3050).
 *
 * الغرض الوحيد: تشغيل مسار SMS/OTP كاملاً في بيئة التطوير المحلية بلا
 * مفاتيح حقيقية. تنفّذ **نفس عقد Resala API v1** المستخرج من التكامل
 * السابق (SRC-RSL-01) حتى يكون كود الإنتاج وكيود التطوير متطابقين —
 * الفارق الوحيد هو عنوان الـ base URL:
 *
 *   POST /pins                       → إنشاء وإرسال رمز OTP (منتج PIN)
 *   GET  /pins                       → قائمة الرسائل JSON (أدوات)
 *   POST /messages/send-template     → إرسال قالب (إشعارات مستقبلية)
 *   GET  /health                     → فحص جهوزية
 *   GET  /inbox                      → صفحة HTML عربية «صندوق المحاكاة»
 *   مصادقة: هيدر Authorization: Bearer <SMS_MOCK_KEY> على مسارات الإرسال.
 *
 * حدود معلنة:
 *  - لا اتصال خارجي ولا أموال: تخزين محلي bun:sqlite داخل هذا المجلد.
 *  - الصفحة تعلن عن نفسها بوضوح «بيئة اختبار — محاكاة» (لا انتحال مزوّد حقيقي).
 *  - الوصول الخدمي عبر 127.0.0.1:3050؛ الوصول المتصفحي عبر البوابة:
 *    ‎?XTransformPort=3050
 */

import { Database } from 'bun:sqlite';

const PORT = 3050;
const MOCK_KEY = process.env.SMS_MOCK_KEY ?? 'rsl-mock-key';

const db = new Database('mock.db', { create: true });
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,             -- 'pin' | 'template'
    phone TEXT NOT NULL,
    content TEXT NOT NULL,
    pin TEXT,                       -- قيمة الرمز (بيئة محاكاة فقط)
    template_id TEXT,
    created_at TEXT NOT NULL
  );
`);

function newId(): string {
  return 'rslm_' + Bun.randomUUIDv7().replaceAll('-', '').slice(0, 20);
}

function generatePin(): string {
  return String(100000 + Math.floor(Math.random() * 900000));
}

function pinContent(pin: string): string {
  return `نبض المدينة: رمز التحقق ${pin}. صالح لمدة 5 دقائق. لا تشاركه مع أحد.`;
}

function unauthorized(): Response {
  return Response.json({ type: 'Unauthorized', message: 'Missing or invalid bearer key' }, { status: 401 });
}

function checkAuth(req: Request): boolean {
  const header = req.headers.get('authorization') || '';
  return header === `Bearer ${MOCK_KEY}`;
}

/** يقبل 09[1-4]XXXXXXX أو 2189[1-4]XXXXXXX ويعيد 218XXXXXXXXX — كما في العقد. */
function normalizeLibyanMobile(phone: string): string | null {
  const compact = phone.replace(/[\s()-]/g, '');
  const intl = compact.startsWith('+') ? compact.slice(1) : compact;
  if (/^09[1-4]\d{7}$/.test(intl)) return '218' + intl.slice(1);
  if (/^2189[1-4]\d{7}$/.test(intl)) return intl;
  return null;
}

const server = Bun.serve({
  port: PORT,
  async fetch(req): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/$/, '') || '/';

    // ── الجهوزية ──
    if (req.method === 'GET' && path === '/health') {
      const count = (db.query('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
      return Response.json({
        ok: true,
        service: 'sms-mock',
        port: PORT,
        messages: count,
        pid: process.pid,
        processStarttime: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      });
    }

    // ── إنشاء PIN (عقد POST /pins) ──
    if (req.method === 'POST' && path === '/pins') {
      if (!checkAuth(req)) return unauthorized();
      let body: { phone?: string } = {};
      try { body = await req.json() as { phone?: string }; } catch { /* جسم فارغ */ }
      const normalized = body.phone ? normalizeLibyanMobile(body.phone) : null;
      if (!normalized) {
        return Response.json({
          type: 'InputValidation',
          errors: { phone: ['Phone must be a valid Libyan mobile (091/092/093/094)'] },
        }, { status: 422 });
      }

      const pin = generatePin();
      const id = newId();
      const now = new Date().toISOString();
      const content = pinContent(pin);
      const len = parseInt(url.searchParams.get('len') || '6', 10);
      const finalPin = Number.isFinite(len) && len >= 4 && len <= 10
        ? String(Math.floor(10 ** (len - 1) + Math.random() * 9 * 10 ** (len - 1)))
        : pin;

      db.query(
        'INSERT INTO messages (id, kind, phone, content, pin, template_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)'
      ).run(id, 'pin', normalized, pinContent(finalPin), finalPin, now);

      // مطابق لشكل استجابة ResalaPinResponse (بيئة محاكاة معلنة)
      return Response.json({
        id,
        pin: finalPin,
        code: 'NABDH-MOCK',
        region: 'LY',
        number: '0910000000',
        content: pinContent(finalPin),
        hit_count: 0,
        created_at: now,
        updated_at: now,
        sender_name: 'NABDH-MOCK',
      });
    }

    // ── قائمة الرسائل JSON (أدوات التطوير) ──
    if (req.method === 'GET' && path === '/pins') {
      const rows = db.query(
        'SELECT id, kind, phone, content, pin, template_id, created_at FROM messages ORDER BY created_at DESC LIMIT 100'
      ).all();
      return Response.json({ data: rows });
    }

    // ── إرسال قالب (عقد POST /messages/send-template) ──
    if (req.method === 'POST' && path === '/messages/send-template') {
      if (!checkAuth(req)) return unauthorized();
      let body: { records?: Array<{ phone?: string; [k: string]: string | undefined }> } = {};
      try { body = await req.json() as typeof body; } catch { /* جسم فارغ */ }
      const templateId = url.searchParams.get('sms_template_id') || 'unknown-template';
      const records = Array.isArray(body.records) ? body.records : [];
      const valid = records.filter((r) => r.phone && normalizeLibyanMobile(r.phone));
      const invalid = records.filter((r) => !r.phone || !normalizeLibyanMobile(r.phone));

      const now = new Date().toISOString();
      for (const record of valid) {
        const placeholders = Object.entries(record)
          .filter(([key]) => key !== 'phone' && key !== 'scheduled_at')
          .map(([key, value]) => `${key}=${value}`)
          .join('، ');
        db.query(
          'INSERT INTO messages (id, kind, phone, content, pin, template_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)'
        ).run(newId(), 'template', normalizeLibyanMobile(record.phone!), `[قالب ${templateId}] ${placeholders || '(بلا متغيرات)'}`, templateId, now);
      }

      return Response.json({
        is_prod: false,
        total_messages: records.length,
        total_free_messages: records.length,
        total_sent_free_messages: valid.length,
        total_cost: 0,
        succeeded: valid.length,
        failed: invalid.length,
        failed_numbers: invalid.map((r) => r.phone || '(empty)'),
        invalid_numbers: invalid.map((r) => r.phone || '(empty)'),
        sender_names: { libyana: 'NABDH-MOCK', almadar: 'NABDH-MOCK' },
        sms_template_version: { id: templateId, version_number: 1, body: '(mock)', status: 'active' },
      });
    }

    // ── صندوق المحاكاة (صفحة HTML عربية) ──
    if (req.method === 'GET' && (path === '/inbox' || path === '/')) {
      const rows = db.query(
        'SELECT id, kind, phone, content, pin, template_id, created_at FROM messages ORDER BY created_at DESC LIMIT 200'
      ).all() as Array<{ id: string; kind: string; phone: string; content: string; pin: string | null; template_id: string | null; created_at: string }>;

      const rowsHtml = rows.length === 0
        ? `<div class="empty">لا رسائل بعد — اطلب رمز OTP من صفحة الحساب ثم حدّث هذه الصفحة.</div>`
        : rows.map((r) => `
          <div class="msg">
            <div class="row"><span class="tag ${r.kind === 'pin' ? 'pin' : 'tpl'}">${r.kind === 'pin' ? 'OTP' : 'قالب'}</span>
              <span class="phone" dir="ltr">${r.phone}</span>
              <span class="time">${r.created_at.replace('T', ' ').slice(0, 19)}</span></div>
            <div class="content">${r.content}</div>
            ${r.pin ? `<div class="code" dir="ltr">${r.pin}</div>` : ''}
          </div>`).join('');

      const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>صندوق المحاكاة — نبض المدينة (بيئة اختبار)</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, 'Segoe UI', sans-serif; background:#0B1120; color:#E2E8F0; margin:0; padding:24px; }
  .wrap { max-width: 560px; margin: 0 auto; }
  h1 { font-size:18px; margin:0 0 4px; }
  .warn { color:#FBBF24; font-size:12px; margin-bottom:20px; border:1px solid #FBBF2433; background:#FBBF2411; padding:8px 12px; border-radius:8px; }
  .msg { background:#111827; border:1px solid #1F2937; border-radius:12px; padding:12px 14px; margin-bottom:10px; }
  .row { display:flex; align-items:center; gap:8px; margin-bottom:6px; font-size:12px; }
  .tag { padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; }
  .tag.pin { background:#065F46; color:#D1FAE5; }
  .tag.tpl { background:#3F3F46; color:#E4E4E7; }
  .phone { color:#93C5FD; direction:ltr; font-family:monospace; }
  .time { color:#6B7280; margin-inline-start:auto; }
  .content { font-size:14px; line-height:1.6; }
  .code { margin-top:8px; font-family:monospace; font-size:24px; letter-spacing:6px; color:#34D399; background:#064E3B33; border-radius:8px; padding:6px 12px; display:inline-block; }
  .empty { color:#6B7280; text-align:center; padding:40px 0; border:1px dashed #1F2937; border-radius:12px; }
  .refresh { display:inline-block; margin-bottom:16px; color:#34D399; font-size:13px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>صندوق رسائل المحاكاة — نبض المدينة</h1>
  <div class="warn">بيئة اختبار محلية (sms-mock على المنفذ 3050) — هذه رسائل وهمية لم تُرسل لأي هاتف حقيقي.</div>
  <a class="refresh" href="/inbox?XTransformPort=3050">تحديث الصفحة</a>
  ${rowsHtml}
</div>
</body>
</html>`;
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    return Response.json({ type: 'NotFound', message: 'Unknown route' }, { status: 404 });
  },
});

console.log(`[sms-mock] محاكاة Resala تعمل على 127.0.0.1:${PORT} — صندوق الرسائل: /inbox`);
