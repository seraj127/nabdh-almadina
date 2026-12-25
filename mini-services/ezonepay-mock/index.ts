/**
 * ezonepay-mock — محاكاة بوابة EzonePay (mini-service، منفذ 3040).
 *
 * الغرض الوحيد: تشغيل مسار الدفع كاملاً في بيئة التطوير المحلية بلا
 * مفاتيح حقيقية. تنفّذ **نفس عقد الـ API العام v1.4** المستخرج من الإضافة
 * الرسمية (سجل المصدر SRC-EZP-01):
 *
 *   POST /payment-link/new                      → { data: { id, link } }
 *   GET  /payment-link/{id}                     → { data: { currentUsageCount, totalAmountPaid, ... } }
 *   GET  /payment-link/{id}/transactions        → { data: { items: [...] } }
 *   GET  /payment-link/list                     → { data: { items: [...] } }
 *   مصادقة: هيدر X-API-Key على مسارات /payment-link* فقط.
 *
 * صفحة السحب: /mock-ezonepay/checkout/{id} — صفحة HTML عربية تعلن عن
 * نفسها بوضوح «بيئة اختبار — محاكاة» (لا انتحال بوابة حقيقية)، بزر
 * تأكيد يحاكي الدفع ثم يعيد التوجيه إلى RedirectUrl المسجلة.
 *
 * حدود معلنة:
 *  - لا أموال ولا اتصال خارجي: تخزين محلي bun:sqlite داخل هذا المجلد.
 *  - إعادة التشغيل تحافظ على الروابط (mock.db) لكن هذا لا يهم للإنتاج —
 *    الإنتاج يستخدم EZONEPAY_MODE=production مع api.ezonepay.ly.
 *  - الوصول الخدمي عبر 127.0.0.1:3040 (كما في recon-scheduler:3004)؛
 *    الوصول المتصفحي عبر البوابة: ‎?XTransformPort=3040.
 */

import { Database } from 'bun:sqlite';

const PORT = 3040;
const MOCK_API_KEY = process.env.EZONEPAY_MOCK_KEY ?? 'ezp-mock-key';

const db = new Database(new URL('./mock.db', import.meta.url).pathname, { create: true });
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS payment_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_reference TEXT NOT NULL UNIQUE,
    internal_reference TEXT,
    title TEXT,
    note TEXT,
    amount REAL NOT NULL,
    redirect_url TEXT NOT NULL,
    customer_first_name TEXT,
    customer_last_name TEXT,
    customer_phone TEXT,
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | paid | cancelled
    usage_count INTEGER NOT NULL DEFAULT 0,
    total_paid REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS link_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id INTEGER NOT NULL,
    order_reference TEXT NOT NULL,
    amount REAL NOT NULL,
    created_at TEXT NOT NULL
  );
`);

interface LinkRow {
  id: number;
  order_reference: string;
  internal_reference: string | null;
  title: string | null;
  note: string | null;
  amount: number;
  redirect_url: string;
  customer_first_name: string | null;
  customer_last_name: string | null;
  customer_phone: string | null;
  status: string;
  usage_count: number;
  total_paid: number;
  created_at: string;
  paid_at: string | null;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function apiError(message: string, status: number): Response {
  // عقد الأخطاء في الإضافة الرسمية: { message } أو { errors: [..] }
  return json({ message, errors: [message] }, status);
}

function sanitizeReference(ref: string): string {
  return (ref.match(/[A-Za-z0-9_.-]/g) ?? []).join('');
}

function checkApiKey(req: Request): boolean {
  return req.headers.get('x-api-key') === MOCK_API_KEY;
}

function nowIso(): string {
  return new Date().toISOString();
}

function getLink(id: number): LinkRow | null {
  return db.query('SELECT * FROM payment_links WHERE id = ?').get(id) as LinkRow | null;
}

function linkDetail(link: LinkRow) {
  // أسماء الحقول تطابق عقد الإضافة (currentUsageCount / totalAmountPaid)
  return {
    id: link.id,
    orderReference: link.order_reference,
    internalReference: link.internal_reference,
    title: link.title,
    note: link.note,
    amount: link.amount,
    status: link.status,
    currentUsageCount: link.usage_count,
    totalAmountPaid: link.total_paid,
    createdAt: link.created_at,
    paidAt: link.paid_at,
  };
}

// ─── صفحة السحب (HTML) ───────────────────────────────────────────────────

function checkoutPage(link: LinkRow): Response {
  const paid = link.status === 'paid';
  const cancelled = link.status === 'cancelled';
  const stateBlock = paid
    ? `<span class="badge ok">مدفوعة ✓</span>`
    : cancelled
      ? `<span class="badge fail">ملغاة</span>`
      : `<span class="badge">بانتظار الدفع</span>`;
  const actions = paid || cancelled
    ? `<a class="btn primary" href="${esc(link.redirect_url)}">العودة إلى المتجر</a>`
    : `
      <button class="btn primary" id="confirm">تأكيد الدفع (محاكاة ناجحة)</button>
      <button class="btn ghost" id="cancel">إلغاء الدفع</button>`;
  const html = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Ezone Pay — بيئة اختبار</title>
<style>
  * { box-sizing: border-box; font-family: system-ui, 'Segoe UI', Tahoma, sans-serif; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: linear-gradient(160deg, #04343f, #00695c); color: #eef7f7; padding: 20px; }
  .sheet { width: 100%; max-width: 400px; background: rgba(255,255,255,.07);
           border: 1px solid rgba(255,255,255,.16); border-radius: 22px; padding: 30px 26px;
           box-shadow: 0 24px 70px rgba(0,0,0,.4); }
  .brand { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
  .logo { display: flex; align-items: center; gap: 10px; font-weight: 800; font-size: 18px; }
  .logo span.mark { width: 36px; height: 36px; border-radius: 11px; display: flex; align-items: center;
                    justify-content: center; background: linear-gradient(135deg, #00C4E8, #00897B);
                    color: #04292e; font-size: 18px; }
  .badge { font-size: 11px; padding: 5px 10px; border-radius: 999px; background: rgba(255,255,255,.14); }
  .badge.ok { background: rgba(52,211,153,.2); color: #6ee7b7; }
  .badge.fail { background: rgba(248,113,113,.18); color: #fca5a5; }
  .test-note { font-size: 12px; background: rgba(251,191,36,.12); color: #fcd34d; border: 1px solid rgba(251,191,36,.25);
               padding: 8px 12px; border-radius: 12px; margin-bottom: 18px; line-height: 1.7; }
  .amount { text-align: center; margin: 8px 0 4px; }
  .amount b { font-size: 40px; letter-spacing: 1px; }
  .amount small { color: rgba(238,247,247,.75); }
  .meta { border-top: 1px dashed rgba(255,255,255,.2); margin-top: 16px; padding-top: 12px;
          font-size: 13px; line-height: 2.1; color: rgba(238,247,247,.85); }
  .meta code { background: rgba(0,0,0,.25); padding: 1px 8px; border-radius: 6px; direction: ltr; display: inline-block; }
  .btns { display: flex; flex-direction: column; gap: 10px; margin-top: 22px; }
  .btn { padding: 14px 18px; border-radius: 14px; border: 0; font-size: 15px; font-weight: 700;
         cursor: pointer; text-align: center; text-decoration: none; transition: transform .12s ease, opacity .12s ease; }
  .btn:active { transform: scale(.98); }
  .btn:disabled { opacity: .55; cursor: wait; }
  .btn.primary { background: linear-gradient(135deg, #00C4E8, #00897B); color: #04292e; }
  .btn.ghost { background: transparent; color: #eef7f7; border: 1px solid rgba(255,255,255,.25); }
  #msg { text-align: center; font-size: 13px; margin-top: 12px; min-height: 18px; color: #a7e8f5; }
</style>
</head>
<body>
  <main class="sheet">
    <div class="brand">
      <div class="logo"><span class="mark">e</span> Ezone Pay</div>
      ${stateBlock}
    </div>
    <div class="test-note">⚠️ بيئة اختبار (محاكاة بوابة EzonePay) — لا يُخصم أي مبلغ حقيقي. في الإنتاج تُستبدل هذه الصفحة بصفحة البوابة الفعلية.</div>
    <div class="amount"><b>${link.amount.toFixed(2)}</b> <small>د.ل</small></div>
    <p style="text-align:center; font-size:13px; color:rgba(238,247,247,.8); margin:0 0 6px;">${esc(link.title ?? '')}</p>
    <div class="meta">
      <div>رقم الطلب: <code>${esc(link.order_reference)}</code></div>
      <div>العميل: ${esc(link.customer_first_name ?? '')} ${esc(link.customer_last_name ?? '')} — <span dir="ltr">${esc(link.customer_phone ?? '')}</span></div>
    </div>
    <div class="btns" id="actions">${actions}</div>
    <p id="msg"></p>
  </main>
  <script>
    (function () {
      var confirmBtn = document.getElementById('confirm');
      var cancelBtn = document.getElementById('cancel');
      var msg = document.getElementById('msg');
      function post(path) {
        if (msg) msg.textContent = '...جارٍ التنفيذ';
        if (confirmBtn) confirmBtn.disabled = true;
        if (cancelBtn) cancelBtn.disabled = true;
        // نحافظ على XTransformPort الموجود في الرابط الحالي حتى تمرّ النداءات عبر البوابة
        fetch(location.pathname + '/' + path + location.search, { method: 'POST' })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (msg) msg.textContent = d.success ? '...يتم تحويلك إلى المتجر' : (d.message || 'تعذر الإجراء');
            if (d.success && d.redirectUrl) {
              setTimeout(function () { window.location.href = d.redirectUrl; }, 400);
            }
          })
          .catch(function () {
            if (msg) msg.textContent = 'تعذر الاتصال بالمحاكي';
            if (confirmBtn) confirmBtn.disabled = false;
            if (cancelBtn) cancelBtn.disabled = false;
          });
      }
      if (confirmBtn) confirmBtn.addEventListener('click', function () { post('confirm'); });
      if (cancelBtn) cancelBtn.addEventListener('click', function () { post('cancel'); });
    })();
  </script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── الخدمة ──────────────────────────────────────────────────────────────

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = req.method.toUpperCase();

    // ── مسارات عقد الـ API (تتطلب X-API-Key) ──
    if (path.startsWith('/payment-link')) {
      if (!checkApiKey(req)) {
        return apiError('Invalid or missing X-API-Key.', 401);
      }

      // POST /payment-link/new
      if (method === 'POST' && path === '/payment-link/new') {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return apiError('Malformed JSON body.', 400);
        }
        const amount = Number(body.Amount ?? body.amount ?? 0);
        const rawRef = String(body.OrderReference ?? body.orderReference ?? '');
        const orderReference = sanitizeReference(rawRef);
        const redirectUrl = String(body.RedirectUrl ?? body.redirectUrl ?? '');
        const title = String(body.Title ?? body.title ?? 'Payment');
        const note = body.Note ?? body.note ?? null;
        const customer = (body.Customer ?? body.customer ?? {}) as Record<string, unknown>;

        if (!(amount > 0)) return apiError('Amount must be greater than zero.', 400);
        if (orderReference === '') return apiError('OrderReference is required (allowed: A-Z a-z 0-9 _ . -).', 400);
        if (!/^https?:\/\//i.test(redirectUrl)) return apiError('RedirectUrl must be an absolute http(s) URL.', 400);

        // IsUniqueOrderReference=true ⇒ رفض ازدواج المرجع (عقد البوابة)
        const exists = db
          .query('SELECT id FROM payment_links WHERE order_reference = ?')
          .get(orderReference) as { id: number } | undefined;
        if (exists) {
          return apiError(`Order reference '${orderReference}' already has a payment link.`, 409);
        }

        const created = nowIso();
        const res = db
          .query(
            `INSERT INTO payment_links
             (order_reference, internal_reference, title, note, amount, redirect_url,
              customer_first_name, customer_last_name, customer_phone, status,
              usage_count, total_paid, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?)`
          )
          .run(
            orderReference,
            String(body.InternalReference ?? body.internalReference ?? orderReference),
            title,
            note === null ? null : String(note),
            amount,
            redirectUrl,
            String(customer.FirstName ?? customer.firstName ?? 'زائر'),
            String(customer.LastName ?? customer.lastName ?? 'نبض المدينة'),
            String(customer.PhoneNumber ?? customer.phoneNumber ?? '0910000000'),
            created
          );

        const id = Number(res.lastInsertRowid);
        // رابط نسبي عبر بوابة الـ sandbox (‎?XTransformPort=3040) — يفتحه
        // متصفح العميل من أصل الطلب نفسه.
        const link = `/mock-ezonepay/checkout/${id}?XTransformPort=${PORT}`;
        return json({ data: { id, link } }, 200);
      }

      // GET /payment-link/list
      if (method === 'GET' && path === '/payment-link/list') {
        const pageNumber = Math.max(1, Number(url.searchParams.get('PageNumber') ?? 1));
        const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('PageSize') ?? 25)));
        const exactAmount = Number(url.searchParams.get('ExactAmount') ?? Number.NaN);
        const all = db
          .query('SELECT * FROM payment_links ORDER BY id DESC')
          .all() as LinkRow[];
        const filtered = Number.isFinite(exactAmount)
          ? all.filter((l) => Math.abs(l.amount - exactAmount) < 0.001)
          : all;
        const items = filtered
          .slice((pageNumber - 1) * pageSize, pageNumber * pageSize)
          .map(linkDetail);
        return json({ data: { items, totalCount: filtered.length } });
      }

      // GET /payment-link/{id} و /payment-link/{id}/transactions
      const detailMatch = path.match(/^\/payment-link\/(\d+)$/);
      const txMatch = path.match(/^\/payment-link\/(\d+)\/transactions$/);
      if (method === 'GET' && (detailMatch || txMatch)) {
        const id = Number((detailMatch ?? txMatch)![1]);
        const link = getLink(id);
        if (!link) return apiError('Payment link not found.', 404);
        if (detailMatch) {
          return json({ data: linkDetail(link) });
        }
        const txns = db
          .query('SELECT * FROM link_transactions WHERE link_id = ? ORDER BY id DESC')
          .all(id) as Array<{ id: number; link_id: number; order_reference: string; amount: number; created_at: string }>;
        const items = txns.map((t) => ({
          id: t.id,
          paymentLinkId: t.link_id,
          orderReference: t.order_reference,
          amount: t.amount,
          status: 'completed',
          createdAt: t.created_at,
        }));
        return json({ data: { items, totalCount: items.length } });
      }

      return apiError('Endpoint not found.', 404);
    }

    // ── صفحة السحب وأحداثها (متاح للعميل النهائي بلا مفتاح) ──
    const checkoutMatch = path.match(/^\/mock-ezonepay\/checkout\/(\d+)$/);
    const actionMatch = path.match(/^\/mock-ezonepay\/checkout\/(\d+)\/(confirm|cancel)$/);

    if (method === 'GET' && checkoutMatch) {
      const link = getLink(Number(checkoutMatch[1]));
      if (!link) {
        return new Response('صفحة الدفع غير موجودة — قد تكون الجلسة انتهت.', {
          status: 404,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return checkoutPage(link);
    }

    if (method === 'POST' && actionMatch) {
      const id = Number(actionMatch[1]);
      const action = actionMatch[2] as 'confirm' | 'cancel';
      const link = getLink(id);
      if (!link) return apiError('Payment link not found.', 404);

      if (action === 'confirm') {
        if (link.status === 'cancelled') {
          return apiError('This payment link was cancelled and cannot be paid.', 409);
        }
        if (link.status !== 'paid') {
          const paidAt = nowIso();
          db.query(
            `UPDATE payment_links
             SET status = 'paid', usage_count = 1, total_paid = ?, paid_at = ?
             WHERE id = ?`
          ).run(link.amount, paidAt, id);
          db.query(
            `INSERT INTO link_transactions (link_id, order_reference, amount, created_at)
             VALUES (?, ?, ?, ?)`
          ).run(id, link.order_reference, link.amount, paidAt);
        }
        return json({ success: true, redirectUrl: link.redirect_url, status: 'paid' });
      }

      // cancel
      if (link.status === 'paid') {
        return json({ success: false, message: 'This payment link is already paid and cannot be cancelled.' }, 409);
      }
      db.query(`UPDATE payment_links SET status = 'cancelled' WHERE id = ?`).run(id);
      return json({ success: true, redirectUrl: link.redirect_url, status: 'cancelled' });
    }

    // ── الصحة والجذر ──
    if (path === '/health') {
      const count = (db.query('SELECT COUNT(*) AS c FROM payment_links').get() as { c: number }).c;
      const paid = (
        db.query(`SELECT COUNT(*) AS c FROM payment_links WHERE status = 'paid'`).get() as { c: number }
      ).c;
      return json({
        ok: true,
        service: 'ezonepay-mock',
        port: PORT,
        contract: 'ezonepay-v1.4 (payment-link)',
        links: count,
        paidLinks: paid,
        note: 'محاكاة محلية فقط — ليست بوابة دفع حقيقية',
      });
    }

    return new Response('not found', { status: 404 });
  },
});

console.log(
  `[ezonepay-mock] listening on :${PORT} — عقد EzonePay v1.4 (محاكاة اختبارية بلا أموال)`
);
