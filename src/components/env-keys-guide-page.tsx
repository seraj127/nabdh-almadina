'use client';

import {
  ArrowRight, FileKey2, ShieldCheck, Terminal, ClipboardList,
  RefreshCw, MonitorSmartphone, AlertTriangle, Lock, KeyRound
} from 'lucide-react';

interface EnvKeysGuidePageProps {
  onBack: () => void;
}

// ── دليل ملف .env — الملف الذي تُوضع فيه مفاتيح API ──
// شاشة داخلية بأسلوب شاشات التنزيل والإعداد في المشروع.
// لا تعرض أي قيم سرّية: القيم المولّدة تظهر كمكان مُخفى عمداً.

const MASKED_ENV_LINES: { n: string; code: string; muted: boolean }[] = [
  { n: '1', code: 'DATABASE_URL=file:/home/z/my-project/db/custom.db', muted: false },
  { n: '2', code: '', muted: false },
  { n: '3', code: '# ── SMS/OTP (وضع المحاكاة المحلية على المنفذ 3050) ──', muted: true },
  { n: '4', code: 'SMS_MODE=mock', muted: false },
  { n: '5', code: 'SMS_MOCK_BASE_URL=http://127.0.0.1:3050', muted: false },
  { n: '6', code: 'SMS_MOCK_KEY=rsl-mock-key', muted: false },
  { n: '7', code: 'JWT_SECRET=<مُخفى — قيمة مولّدة>', muted: false },
  { n: '8', code: 'OTP_SECRET=<مُخفى — قيمة مولّدة>', muted: false },
  { n: '9', code: 'SEED_ADMIN_PASSWORD=<مُخفى — كلمة مرور مولّدة>', muted: false },
];

function EnvLine({ n, code, muted }: { n: string; code: string; muted: boolean }) {
  return (
    <div className="flex items-baseline gap-3" dir="ltr" style={{ textAlign: 'left' }}>
      <span className="w-5 flex-none text-stone-500 select-none" style={{ fontSize: '0.7rem' }}>{n}</span>
      <span className={muted ? 'text-stone-400' : 'text-emerald-300'} style={{ fontFamily: 'Consolas, monospace', fontSize: '0.82rem', whiteSpace: 'pre-wrap' }}>
        {code || ' '}
      </span>
    </div>
  );
}

function EnvBlock({ lines }: { lines: { code: string }[] }) {
  return (
    <div className="rounded-xl bg-stone-900 px-4 py-3 overflow-x-auto" dir="ltr">
      {lines.map((l, i) => (
        <div key={i} style={{ textAlign: 'left' }}>
          <span style={{ fontFamily: 'Consolas, monospace', fontSize: '0.82rem', whiteSpace: 'pre-wrap' }} className={l.code.startsWith('#') ? 'text-stone-400' : 'text-emerald-300'}>
            {l.code || ' '}
          </span>
        </div>
      ))}
    </div>
  );
}

export function EnvKeysGuidePage({ onBack }: EnvKeysGuidePageProps) {
  return (
    <div className="min-h-screen flex flex-col bg-stone-50 text-stone-900" dir="rtl">
      {/* الترويسة */}
      <header className="bg-white border-b border-stone-200">
        <div className="max-w-3xl mx-auto w-full px-4 py-4 flex items-center gap-3">
          <button
            onClick={onBack}
            className="flex items-center gap-1.5 rounded-full bg-stone-100 hover:bg-stone-200 px-3.5 py-2 text-sm font-semibold text-stone-700 transition-colors"
            aria-label="العودة للمتجر"
          >
            <ArrowRight size={16} />
            العودة للمتجر
          </button>
          <div>
            <h1 className="text-lg font-bold flex items-center gap-2">
              <FileKey2 size={20} className="text-emerald-600" />
              الملف الذي تضع فيه مفاتيح API
            </h1>
            <p className="text-xs text-stone-500">نبض المدينة — الدليل البصري لملف .env</p>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-3xl mx-auto px-4 py-6 space-y-5">

        {/* 1 — اسم الملف ومكانه */}
        <section className="bg-white border border-stone-200 rounded-xl p-5">
          <h2 className="font-bold mb-3 flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-emerald-50 text-emerald-600 text-sm flex-none">1</span>
            اسم الملف ومكانه
          </h2>
          <p className="text-sm leading-7 text-stone-700">
            الملف اسمه <code className="bg-stone-100 border border-stone-200 rounded px-1.5 py-0.5 text-xs" dir="ltr">.env</code> بالضبط
            (نقطة في البداية، بلا امتداد)، ويوضع في <strong>جذر المشروع</strong> — المجلد نفسه الذي يحتوي <code dir="ltr">package.json</code>.
          </p>
          <div className="mt-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 text-sm flex items-start gap-2">
            <ShieldCheck size={18} className="flex-none mt-0.5" />
            <span>الملف <strong>مُهمَل في git</strong> (مثبت في .gitignore، السطور 37-39 و117) — لن يُرفع إلى GitHub أبداً مهما حدث.</span>
          </div>
          <div className="mt-2 rounded-lg bg-stone-100 border border-stone-200 text-stone-700 px-4 py-3 text-sm flex items-start gap-2">
            <Lock size={18} className="flex-none mt-0.5" />
            <span>
              لا تخلط بينه وبين <code dir="ltr">.env.example</code>: ذلك نموذج توثيقي مُتعقّب يشرح الأسماء بلا قيم.
              المفاتيح الحقيقية توضع في <code dir="ltr">.env</code> فقط.
            </span>
          </div>
        </section>

        {/* 2 — الملف الحالي */}
        <section className="bg-white border border-stone-200 rounded-xl p-5">
          <h2 className="font-bold mb-1 flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-emerald-50 text-emerald-600 text-sm flex-none">2</span>
            شكل الملف كما هو الآن في بيئة التطوير
          </h2>
          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 mb-3 inline-block">
            القيم السرّية مُخفية عمداً وفق قواعد المشروع — هذه القيم تطويرية وليست مفاتيح حقيقية
          </p>
          <div className="rounded-xl bg-stone-900 px-4 py-3 overflow-x-auto">
            {MASKED_ENV_LINES.map((l) => <EnvLine key={l.n} {...l} />)}
          </div>
          <p className="mt-3 text-sm text-stone-600 leading-7">
            لاحظ: <strong>لا يوجد أي متغير دفع بعد</strong> — لهذا بوابة الدفع معطّلة (الإغلاق الآمن).
            مفاتيحك الحقيقية ستُضاف هنا عند التفعيل في الإنتاج.
          </p>
        </section>

        {/* 3 — الكتل التي ستضيفها */}
        <section className="bg-white border border-stone-200 rounded-xl p-5">
          <h2 className="font-bold mb-3 flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-emerald-50 text-emerald-600 text-sm flex-none">3</span>
            الكتل التي ستضيفها عند التفعيل (تُلحق بنهاية الملف)
          </h2>

          <h3 className="text-sm font-bold mb-2">أ) بوابة الدفع — EzonePay</h3>
          <EnvBlock lines={[
            { code: 'EZONEPAY_MODE=production' },
            { code: 'EZONEPAY_API_KEY=<المفتاح_من_عقد_EzonePay>' },
            { code: 'EZONEPAY_BASE_URL=https://api.ezonepay.ly' },
          ]} />
          <div className="mt-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-4 py-3 text-sm flex items-start gap-2">
            <AlertTriangle size={18} className="flex-none mt-0.5" />
            <span>
              القيمة الصحيحة هي <code dir="ltr">production</code> حرفياً. الكود يقبل فقط:
              production / dev / mock / disabled — وأي قيمة أخرى (مثل live أو test) تسقط تلقائياً إلى وضع المحاكاة.
            </span>
          </div>

          <h3 className="text-sm font-bold mt-4 mb-2">وضع التجربة — مفتاح من لوحة demo.ezonepay.ly</h3>
          <EnvBlock lines={[
            { code: 'EZONEPAY_MODE=dev' },
            { code: 'EZONEPAY_DEV_API_KEY=<المفتاح_التجريبي>' },
            { code: 'EZONEPAY_DEV_BASE_URL=https://demo.ezonepay.ly' },
          ]} />
          <p className="mt-2 text-xs text-stone-500 leading-6">
            للتجربة قبل الإنتاج: أنشئ المفتاح من لوحة demo.ezonepay.ly بعد الدخول (الإعدادات ← مفاتيح API).
            أكّد عنوان الـ API الفعلي من وثائق اللوحة نفسها بعد الدخول — الكود يدعم عنوانَي التجربة
            (demo.ezonepay.ly وtest.ezonepay.ly) وكلا الخادمين حيّ ويستجيب.
          </p>

          <h3 className="text-sm font-bold mt-5 mb-2">ب) خدمة الرسائل — Resala</h3>
          <EnvBlock lines={[
            { code: 'SMS_MODE=live' },
            { code: 'RESALA_API_KEY=rsl_XXXXXXXXXXXXXXXX' },
            { code: 'RESALA_API_BASE_URL=https://dev.resala.ly/api/v1' },
            { code: 'RESALA_SENDER=<اسم_المرسل_المعتمد>' },
          ]} />
          <p className="mt-2 text-xs text-stone-500">
            الآن في التطوير القيم تجريبية: SMS_MODE=mock مع المحاكاة المحلية على المنفذ 3050.
            عند التفعيل تستبدل هذه الثلاثة بقيم live أعلاه.
          </p>

          <h3 className="text-sm font-bold mt-5 mb-2">ج) خدمة OTP — لا مفتاح مزوّد لها</h3>
          <EnvBlock lines={[{ code: 'OTP_SECRET=<ناتج الأمر: openssl rand -hex 48>' }]} />
          <div className="mt-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 text-sm flex items-start gap-2">
            <KeyRound size={18} className="flex-none mt-0.5" />
            <span>
              رموز التحقق يولّدها تطبيقك وترسلها عبر قناة SMS (Resala). «مفتاحها» الوحيد سرّ تشفير محلي
              تولّده أنت بالأمر <code dir="ltr">openssl rand -hex 48</code>. موجود بالفعل في بيئة التطوير،
              ويجب توليد قيمة جديدة مستقلة للإنتاج.
            </span>
          </div>
        </section>

        {/* 4 — قواعد الكتابة */}
        <section className="bg-white border border-stone-200 rounded-xl p-5">
          <h2 className="font-bold mb-3 flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-emerald-50 text-emerald-600 text-sm flex-none">4</span>
            قواعد كتابة الملف
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="bg-stone-100">
                  <th className="border border-stone-200 px-3 py-2 text-right">القاعدة</th>
                  <th className="border border-stone-200 px-3 py-2 text-right">صحيح</th>
                  <th className="border border-stone-200 px-3 py-2 text-right">خطأ</th>
                </tr>
              </thead>
              <tbody>
                <tr><td className="border border-stone-200 px-3 py-2">بلا مسافات حول علامة يساوي</td><td className="border border-stone-200 px-3 py-2" dir="ltr">SMS_MODE=live</td><td className="border border-stone-200 px-3 py-2" dir="ltr">SMS_MODE = live</td></tr>
                <tr><td className="border border-stone-200 px-3 py-2">بلا علامات اقتباس</td><td className="border border-stone-200 px-3 py-2" dir="ltr">RESALA_SENDER=Nabdh</td><td className="border border-stone-200 px-3 py-2" dir="ltr">RESALA_SENDER=&quot;Nabdh&quot;</td></tr>
                <tr><td className="border border-stone-200 px-3 py-2">متغير واحد لكل سطر</td><td className="border border-stone-200 px-3 py-2">سطر لكل متغير</td><td className="border border-stone-200 px-3 py-2">فاصلة بين متغيرين</td></tr>
                <tr><td className="border border-stone-200 px-3 py-2">التعليق يبدأ بـ #</td><td className="border border-stone-200 px-3 py-2" dir="ltr">{'# بوابة الدفع'}</td><td className="border border-stone-200 px-3 py-2" dir="ltr">{'// بوابة الدفع'}</td></tr>
              </tbody>
            </table>
          </div>
        </section>

        {/* 5 — بعد الحفظ */}
        <section className="bg-white border border-stone-200 rounded-xl p-5">
          <h2 className="font-bold mb-3 flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-emerald-50 text-emerald-600 text-sm flex-none">5</span>
            بعد الحفظ — إلزامي
          </h2>
          <ol className="text-sm leading-7 text-stone-700 space-y-2 list-decimal ms-5">
            <li className="flex items-start gap-2">
              <RefreshCw size={16} className="flex-none mt-1.5 text-emerald-600" />
              <span><strong>إعادة تشغيل خدمة التطبيق</strong> — المتغيرات تُقرأ عند إقلاع العملية فقط، ولا تُقرأ بعدها مهما عدّلت الملف.</span>
            </li>
            <li className="flex items-start gap-2">
              <ClipboardList size={16} className="flex-none mt-1.5 text-emerald-600" />
              <span><strong>التحقق:</strong> لوحة الإدارة ← إعدادات ← حالة التكاملات التجارية. الدفع ينتقل إلى production وSMS إلى live.</span>
            </li>
            <li className="flex items-start gap-2">
              <MonitorSmartphone size={16} className="flex-none mt-1.5 text-emerald-600" />
              <span><strong>الاختبار الحقيقي:</strong> توثيق هاتفك الشخصي من صفحة الحساب (يصل رمز فعلي)، ثم دفعة صغيرة حقيقية تظهر في تقرير المطابقة بنتيجة نظيفة.</span>
            </li>
          </ol>
        </section>

        {/* 6 — كيف تفتحه بنفسك */}
        <section className="bg-white border border-stone-200 rounded-xl p-5">
          <h2 className="font-bold mb-3 flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-emerald-50 text-emerald-600 text-sm flex-none">6</span>
            كيف تفتح الملف بنفسك خارج هذه البيئة
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="bg-stone-100">
                  <th className="border border-stone-200 px-3 py-2 text-right">البيئة</th>
                  <th className="border border-stone-200 px-3 py-2 text-right">الطريقة</th>
                </tr>
              </thead>
              <tbody>
                <tr><td className="border border-stone-200 px-3 py-2">خادم الإنتاج (Linux)</td><td className="border border-stone-200 px-3 py-2">cd إلى جذر المشروع ثم <code dir="ltr">nano .env</code> — ولبدء نسخة جديدة: <code dir="ltr">cp .env.example .env</code></td></tr>
                <tr><td className="border border-stone-200 px-3 py-2">جهازك (VS Code)</td><td className="border border-stone-200 px-3 py-2">افتح مجلد المشروع ← الملف .env في القائمة الجانبية</td></tr>
                <tr><td className="border border-stone-200 px-3 py-2">جهازك (المفكرة)</td><td className="border border-stone-200 px-3 py-2">افتح الملف واحفظ بترميز UTF-8 بدون BOM</td></tr>
                <tr><td className="border border-stone-200 px-3 py-2">لوحة استضافة</td><td className="border border-stone-200 px-3 py-2">لا ملف — تُضاف من Settings ← Environment Variables ثم Redeploy</td></tr>
              </tbody>
            </table>
          </div>
          <div className="mt-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-4 py-3 text-sm flex items-start gap-2">
            <Terminal size={18} className="flex-none mt-0.5" />
            <span>
              قاعدة أمنية: المفاتيح الحقيقية لا تُكتب أبداً في <code dir="ltr">.env.example</code>
              ولا في رسائل المحادثة ولا في أي ملف كود — فقط في <code dir="ltr">.env</code> على الخادم أو جهازك.
            </span>
          </div>
        </section>

      </main>

      <footer className="bg-white border-t border-stone-200 mt-auto">
        <div className="max-w-3xl mx-auto w-full px-4 py-3 text-center text-xs text-stone-500">
          هذه الشاشة عرض توضيحي بلا أي مفاتيح حقيقية — نبض المدينة 2026-12-24
        </div>
      </footer>
    </div>
  );
}
