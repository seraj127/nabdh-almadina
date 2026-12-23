import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import {
  getEzonePayConfig,
  verifyEzonePayToken,
  refreshEzonePayTransaction,
  computeEzonePayToken,
  EZONEPAY_LINK_TTL_MIN,
} from '@/lib/payments/ezonepay';

export const dynamic = 'force-dynamic';

// ═══════════════════════════════════════════════════════════════════════
// GET /api/payment/ezonepay/return?ref={txnId}&t={hmac}
//
// وجهة RedirectUrl التي تسجلها المنصة لدى EzonePay — تعود إليها بوابة
// الدفع بمتصفح العميل بعد إتمام الصفحة. بدون جلسة إلزامية: القدرة هي
// رمز HMAC الموقّع الخاص بالدفعة نفسها (بديل nonce الإضافة الرسمية).
//
// يعيد صفحة تأكيد صغيرة عربية RTL:
//   - مدفوع     → رسالة نجاح + زر العودة إلى المتجر (/)
//   - غير مؤكد  → استقصاء تلقائي كل 4 ثوانٍ حتى التأكيد ثم زر العودة
// ═══════════════════════════════════════════════════════════════════════

function page(title: string, bodyHtml: string, extraScript = ''): NextResponse {
  const html = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; font-family: system-ui, 'Segoe UI', Tahoma, sans-serif; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: linear-gradient(135deg, #004B63, #00897B); color: #f4fbfc; padding: 24px; }
  .card { background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.18);
          backdrop-filter: blur(8px); border-radius: 20px; padding: 34px 28px; max-width: 420px;
          width: 100%; text-align: center; box-shadow: 0 20px 60px rgba(0,0,0,0.35); }
  .icon { width: 76px; height: 76px; margin: 0 auto 18px; border-radius: 50%;
          display: flex; align-items: center; justify-content: center; font-size: 34px;
          background: rgba(255,255,255,0.12); }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { font-size: 14px; line-height: 1.8; margin: 0 0 6px; color: rgba(244,251,252,0.85); }
  code { background: rgba(0,0,0,0.25); padding: 2px 8px; border-radius: 6px; font-size: 12px; }
  a.btn { display: inline-block; margin-top: 20px; padding: 12px 30px; border-radius: 12px;
          background: #00C4E8; color: #00323d; font-weight: 700; font-size: 14px;
          text-decoration: none; transition: transform .15s ease; }
  a.btn:hover { transform: translateY(-1px); }
  .spinner { width: 30px; height: 30px; margin: 0 auto 14px; border-radius: 50%;
             border: 3px solid rgba(255,255,255,0.25); border-top-color: #00C4E8;
             animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
  <main class="card">
    ${bodyHtml}
  </main>
  ${extraScript ? `<script>${extraScript}</script>` : ''}
</body>
</html>`;
  return new NextResponse(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
    },
  });
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const ref = searchParams.get('ref') ?? '';
  const t = searchParams.get('t') ?? '';

  const fail = (msg: string, status = 400) =>
    new NextResponse(msg, {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });

  if (!/^[A-Za-z0-9_.-]{5,64}$/.test(ref)) {
    return fail('مرجع دفعة غير صالح', 400);
  }

  const txn = await db.paymentTransaction.findUnique({ where: { id: ref } });
  if (!txn || txn.method !== 'ezonepay') {
    return fail('دفعة غير موجودة', 404);
  }

  // إعادة بناء إعداد الدفعة من سجلها ثم التحقق من الرمز
  let mode: string = txn.gatewayName === 'ezonepay-mock' ? 'mock' : 'production';
  try {
    const meta = JSON.parse(txn.metadata ?? '{}') as Record<string, unknown>;
    if (typeof meta.mode === 'string' && meta.mode) mode = meta.mode;
  } catch { /* اشتقاق من gatewayName */ }
  if (txn.gatewayName === 'ezonepay-mock') mode = 'mock';
  const config = getEzonePayConfig(mode);

  if (!verifyEzonePayToken(config, ref, t)) {
    return fail('رمز تحقق الدفعة غير صالح', 403);
  }

  const refresh = await refreshEzonePayTransaction(ref);

  if (refresh?.paid) {
    return page(
      'تم الدفع — نبض المدينة',
      `<div class="icon">✅</div>
       <h1>تم تأكيد الدفع بنجاح</h1>
       <p>وصلنا مبلغ طلبك عبر بوابة Ezone Pay، ويمكنك متابعة حالة الطلب من متجر نبض المدينة.</p>
       <p>رقم المعاملة: <code>${ref.slice(0, 12)}…</code></p>
       <a class="btn" href="/">العودة إلى المتجر</a>`
    );
  }

  // ما زال بانتظار التأكيد: استقصاء تلقائي من الصفحة نفسها
  const statusUrl = `/api/payment/ezonepay/status/${encodeURIComponent(ref)}?t=${computeEzonePayToken(config, ref)}`;
  return page(
    'بانتظار تأكيد الدفع — نبض المدينة',
    `<div class="spinner"></div>
     <h1>بانتظار تأكيد الدفع</h1>
     <p>اكتملت صفحة الدفع، ونؤكد الآن استلام المبلغ من بوابة Ezone Pay…</p>
     <p>رقم المعاملة: <code>${ref.slice(0, 12)}…</code></p>
     <a class="btn" href="/">العودة إلى المتجر</a>`,
    `
     var attempts = 0;
     var timer = setInterval(function () {
       attempts++;
       fetch('${statusUrl}', { headers: { 'Accept': 'application/json' } })
         .then(function (r) { return r.json(); })
         .then(function (d) {
           if (d && d.paid) {
             clearInterval(timer);
             location.reload();
           }
         })
         .catch(function () {});
       if (attempts >= 40) { clearInterval(timer); } // ~دقيقتان ونصف ثم يتوقف الاستقصاء
     }, 4000);
    `
  );
}
