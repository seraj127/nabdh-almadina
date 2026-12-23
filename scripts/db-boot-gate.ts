/**
 * بوابة إقلاع القاعدة — نسخة مستقلة تعمل قبل بدء الخادم (لا داخله).
 *
 * هذا هو التجسيد الصحيح لتصميم الخطة («بوابة إقلاع من خطوتين قبل بدء خادم
 * التطوير») ولمبدأ M-01 (قفل تهيئة مستقل عن Next): تشغيلها داخل
 * instrumentation.ts أفشل تصريف حزمة edge في Next (لا تحتمل node:fs في
 * سلسلة الاستيراد) فحُمّل القرار إلى ما قبل الخادم كما في التصميم الأصلي.
 *
 * التصنيف: نفس النموذج الخماسي في src/lib/db-state.ts (M-03/M-15) —
 * مصدر حقيقة واحد، يشترك مع REC-09 في تقرير المطابقة.
 *
 * السلوك (M-02):
 *  - CLASSIFICATION_FAILED → خروج غير صفري دائماً (M-15: فشل التصنيف ليس
 *    «قاعدة فارغة» ولا «تطابقاً ناجحاً»).
 *  - UNINITIALIZED/EMPTY في التطوير → تنبيه صريح فقط ثم يواصل (exit 0).
 *  - UNINITIALIZED/EMPTY في الإنتاج (NODE_ENV=production) → حجب الإقلاع
 *    (exit 1) إلا بتصريح صريح ALLOW_EMPTY_DB=1 — ويُقبل التصريح فقط مع
 *    SQLite محلي، ويُتجاهل كلياً تحت SUPABASE.
 *
 * الاستخدام:
 *   bun run scripts/db-boot-gate.ts                       (تطوير: تنبيه)
 *   NODE_ENV=production bun run scripts/db-boot-gate.ts  (إنتاج: حجب عند الفراغ)
 *
 * مواضع الاستدعاء: .zscripts/dev.sh (قبل بدء خادم التطوير) وسكربت start
 * في package.json (إقلاع إنتاج self-hosted). نشر Vercel لا يشغّل خادم
 * التطبيق أثناء البناء فلا تُربط البوطة به (مصدر حقيقة الإنتاج هناك هو
 * Supabase نفسه وفق ADR-001).
 */
import { classifyDatabase } from '../src/lib/db-state'

async function main(): Promise<number> {
  const isProduction = process.env.NODE_ENV === 'production'
  const result = await classifyDatabase()
  const line =
    `[db-boot-gate] provider=${result.provider} state=${result.state} ` +
    `counts(users/products/orders)=${result.counts.users}/${result.counts.products}/${result.counts.orders}` +
    (result.fileCreatedAt ? ` fileCreatedAt=${result.fileCreatedAt}` : '')

  if (result.state === 'CLASSIFICATION_FAILED') {
    console.error(
      `${line} — تعذر التصنيف (${result.error ?? 'سبب غير معروف'}) — ` +
      'لا يُصنَّف «قاعدة فارغة» ولا «تطابقاً ناجحاً» (M-15). الإقلاع ممنوع.'
    )
    return 1
  }

  if (result.state === 'UNINITIALIZED' || result.state === 'EMPTY') {
    if (isProduction) {
      // M-02: التصريح مقصور على SQLite المحلي، ويُتجاهل تحت SUPABASE
      const allowEmpty = process.env.ALLOW_EMPTY_DB === '1' && result.provider === 'sqlite'
      if (!allowEmpty) {
        console.error(
          `${line} — BOOT BLOCKED: القاعدة ${result.state === 'EMPTY' ? 'فارغة (جداول مرجعية صفرية)' : 'غير مهيأة'} — ` +
          'يُمنع إقلاع الإنتاج. زرع القاعدة أولاً، أو ALLOW_EMPTY_DB=1 (يُقبل لـ SQLite محلي فقط، ويُتجاهل تحت SUPABASE).'
        )
        return 1
      }
      console.warn(`${line} — سُمح إقلاع الإنتاج عبر ALLOW_EMPTY_DB=1 (sqlite فقط)`)
      return 0
    }
    console.warn(
      `${line} — تحذير إقلاع صريح (REC-09): القاعدة ` +
      `${result.state === 'EMPTY' ? 'فارغة (الجداول المرجعية صفرية)' : 'غير مهيأة (طبيعي قبل التهيئة الأولى)'} — يواصل الإقلاع في التطوير.`
    )
    return 0
  }

  console.log(line)
  return 0
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error('[db-boot-gate] fatal:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
