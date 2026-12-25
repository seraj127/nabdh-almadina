# سجل التقدم — نبض المدينة

## جلسة (30 نوفمبر 2026): نقل المشروع لبيئة التطوير السحابية + إصلاحات حرجة

### النقل الكامل
- جُلب المشروع كاملاً من GitHub (`seraj127/nabdh-almadina`) وأُعيد إعداده: `bun install` (917 حزمة)، توليد عميلي Prisma (sqlite + postgresql)، `db:push` + `db:seed` (143 منتجاً، 23 فئة، 8 طلبات، مستخدم مدير).
- `.env`: أُضيف `JWT_SECRET` (64-hex) و`SEED_ADMIN_PASSWORD` — كلاهما إلزامي (الكود يرفض العمل بدونهما).
- خدما Socket.IO (3004) والتنزيل (3031) تعملان من `mini-services/`.

### إصلاح 1 — CSP يكسر وضع التطوير (حرج)
- **العطل:** أنيميشنات الصفحة الرئيسية لا تعمل (`opacity: 0` دائم)، و`react-refresh` يفشل بتقييم الوحدات.
- **السبب:** سياسة `script-src` بدون `'unsafe-eval'` بينما webpack-dev/HMR يترجم الوحدات بـ eval.
- **الإصلاح:** `next.config.ts` يبني الـCSP ديناميكياً — `'unsafe-eval'` في `NODE_ENV=development` فقط؛ الإنتاج يبقى بالسياسة الصارمة.

### إصلاح 2 — OOM في بيئة الذاكرة المحدودة (حرج)
- **العطل:** خادم التطوير يُقتل بـ OOM عند ~2.4-2.8GB RSS أثناء ترجمة حزمة لوحة التحكم.
- **الإصلاح:** تعطيل source maps في التطوير + `experimental.webpackMemoryOptimizations` + `onDemandEntries` (30s/صفحتان) + `NODE_OPTIONS=--max-old-space-size=1024` في سكربت `dev`.
- **النتيجة:** الذروة ~1.7-1.8GB RSS مع بقاء كامل الوظائف (تم التحقق بالتصفح الفعلي).

### التحقق الشامل (Agent Browser)
- الرئيسية (hero + منتجات + أقسام)، البحث الفوري، تفاصيل المنتج، السلة (إضافة/تعديل كمية)، تسجيل دخول المدير، لوحة التحكم (إحصائيات/رسوم/طلبات)، المساعد الذكي `/api/chat` (رد LLM عربي صحيح) — كلها تعمل.

---

## جلسة (17 أغسطس 2026): DB-001 مكتمل + تحسينات

### DB-001 — مُنفَّذ بالكامل
- جدول `_prisma_migrations` أُنشئ + `20260815000000_init` مسجّل كمنفّذ في قاعدة الإنتاج (SQL مباشر عبر pg — Prisma CLI كان يعلّق مع pooler سوبابيز).
- أي تغيير مستقبلي على الـSchema يمرّ عبر `prisma migrate dev` فقط.

### مزامنة أسرع (مكتمل)
- مؤقت 60 ثانية خفيف (favorites + cart) أُضيف بجانب المؤقت الأصلي 5 دقائق.
- الوضع الليلي/النهاري أصبح تفاعلياً (يُحفظ في localStorage + يُزامن CSS).

---

## جلسة سابقة (16 أغسطس 2026): اعتماد الدستور v3.0.0

### التقييم
- قرأتُ `AI_ENGINEERING_CONSTITUTION_v3.0.0` (104 قواعد) — **متوافق** مع المشروع ويمكن تنفيذه دون ضرر (إطار حوكمة + بروتوكول تبني Brownfield + فصل عام/خاص).

### ما نُفّذ (وثائق فقط — صفر مخاطر)
- `docs/constitution/AI_ENGINEERING_CONSTITUTION.md` — الدستور كاملاً في الريبو.
- `docs/project/PROJECT_MAP.md` — خريطة حيّة (DOC-003).
- `docs/project/PROJECT_QUALITY_PROFILE.yaml` — ملف الجودة الخاص بالمشروع (§29): موازين أداء، تغطية 60%، WCAG 2.2 AA، ar/en، أندرويد/ويب.
- ملحق v3 في `docs/COMPLIANCE_MATRIX.md` — القواعد الجديدة بحالتها (104 قواعد).
- اعتماد تنسيق "تقرير الامتثال لكل مهمة" (§27) للجولات القادمة.

### المتبقي من الدستور
- Phase 1: اختبارات توصيفية أعمق (جارية مع كل إصلاح).
- Phase 3: أولوية الأمان → البيانات → العقود → المعمارية (نصف منفذ).
- Phase 4: بوابات CI (يحتاج `workflow` scope).

---

## جلسة سابقة (15 أغسطس 2026): الامتثال — DOPS-002 + DB-001 + BE-001

### DOPS-002 — أمن مفتاح توقيع الـAPK
- `android/app/build.gradle`: كلمة مرور المفتاح تُقرأ من متغير البيئة `NABD_KEYSTORE_PASSWORD` (بدل الكشف في الكود)؛ بناء الـrelease يفشل بسرعة إن لم تُضبط.
- الـworkflow المحلي `.github/workflows/build-apk.yml` يمرّر السر من `secrets.NABD_KEYSTORE_PASSWORD` (لرفعه لاحقاً عند تفعيل `workflow` scope).

### DB-001 — Migrations بدل ALTER اليدوي
- `prisma/migrations/20260815000000_init/migration.sql`: baseline كامل (37 جدولاً، يتضمن `preferences`).
- `migration_lock.toml` + `MIGRATION_README.md` بخطوات التبني (`prisma migrate resolve --applied 20260815000000_init` على الإنتاج مرة واحدة).
- الرفعات القادمة: DOPS-002 + DB-001.

---

## جلسة سابقة (15 أغسطس 2026): الامتثال للدستور — Phase 0 + API-001

### Phase 0 — التدقيق
- `docs/COMPLIANCE_MATRIX.md`: مصفوفة 68 قاعدة × الحالة × الدليل — ✅ 12 · ⚠️ 24 · ❌ 26 · 🔧 6.
- `docs/adr/ADR-001-nextjs-supabase-single-codebase.md`: أول قرار معماري موثق.

### API-001 — عقد OpenAPI (إصلاح جراحي)
- `docs/openapi.yaml`: مواصفة OpenAPI 3.0.3 لنقاط: auth/login+profile، favorites (GET/POST/PUT/DELETE)، products (+{id})، categories، orders — مع securityScheme للجلسة ومخططات كاملة.
- الرفعات: `c5e06a9` (Phase 0)، ومواصفة API قادمة.

### الأولويات المتبقية (🔧)
- DB-001: تحويل تغييرات الـSchema إلى migrations.
- BE-001: فصل طبقة service للـroutes الحرجة.
- ORG-002: تقسيم الملفات الضخمة.
- DOPS-002: نقل كلمة مرور توقيع APK لمتغير بيئة.
- CICD-001: ربط الاختبارات بـ CI (يحتاج `workflow` scope).

---

## جلسة سابقة (15 أغسطس 2026): تأسيس الاختبارات (اختبارات الوحدات + API)

- تم تثبيت: `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/jest-dom`, `@vitest/coverage-v8`.
- الإعداد: `vitest.config.mts` (بيئة jsdom، alias `@`) + `vitest.setup.ts`.
- سكربتات: `npm test`, `npm run test:run`, `npm run test:watch`, `npm run test:coverage`.
- **17 اختباراً ناجحاً**:
  - `src/stores/__tests__/language-store.test.ts` (7) — اللغة، الاتجاه، الحارس، الترجمات.
  - `src/stores/__tests__/favorites-store.test.ts` (4) — تبديل/إضافة/مسح المفضلة.
  - `src/app/api/favorites/__tests__/route.test.ts` (6) — POST idempotent، 400/404، DELETE، GET (بمحاكاة db والمصادقة — **لا تمس الإنتاج**).
- مرفوع على GitHub (`7bd0d74`).
- ملاحظة: `package-lock.json` متجاهل عمداً في هذا المشروع.
- الخطوة التالية (عند الطلب): اختبارات E2E/UI (Playwright)، CI للاختبارات في GitHub Actions.

### توسعة الاختبارات — 29 اختباراً ناجحاً (6 ملفات)
- `src/app/api/auth/login/__tests__/route.test.ts` (6) — **تغطية 92%**: نجاح، 400/401/403/429، سجل التدقيق، الكوكيز.
- `src/app/api/categories/__tests__/route.test.ts` (3) — قائمة، بالـslug، 404.
- `src/app/api/products/__tests__/route.test.ts` (3) — قائمة بتحويل الأسعار/الصور، isActive، بحث/حد.
- تعديل `vitest.config.mts`: التغطية تشمل نقاط API.
- مرفوع على GitHub: `45843f2`, `7c28abd`.

---

## جلسة سابقة (15 أغسطس 2026): حل دائم لتحميل الـAPK + مراجعة النسخ

### الحل الدائم لتحميل الـAPK
- المشكلة: نشر Vercel القادم من git لا يحتوي `public/nabd-al-madina.apk` (متجاهل في git) → تحميل التطبيق 404.
- الحل: رفع الـAPK إلى **Supabase Storage** (bucket عام `apk`) — يعمل من أي نشر.
  - الرابط العام: `https://bqcymuoednrbtdywwmwz.supabase.co/storage/v1/object/public/apk/nabd-al-madina.apk` (200، 27,860,253 بايت).
  - أُضيف الثابت `APK_DOWNLOAD_URL` في `src/lib/api-bridge.ts` ووُجّهت إليه روابط التحميل في: `apk-download-page.tsx`, `mobile-download-page.tsx`, `header.tsx`.
  - منشور على Vercel (`99g3v8aq2`) + مرفوع على GitHub (`038d8b0`).
- سكربتات الرفع الاحتياطية: `D:\temp\opencode\upload-apk.js` (كامل) و`upload-apk-tus.js` (مجزأ TUS).

### مراجعة نسخ المشروع (18 نسخة)
- النسخة الحية (`يافيها يا في البيس\nabdh-almadina-full`) **هي الأكمل** (وحيدة تحمل كل شيء بما فيه الـAPK).
- النسخ شبه المكتملة (تنقصها الـAPK فقط): النبض المنبوظ، بع بع، NO and NO، التحميلة الاخيرة، النبض 1000000، فيه كل شئ، مضغوط جدا، city-pulse-full.
- نسخ قديمة/ناقصة: v4.0.0، `D:\nabd-project`، نسخة `التنزيلات 1` (بلا موبايل/Android).

### متبقٍ
- رفع ملف CI/CD (يحتاج `workflow` scope في توكن GitHub) — الملف جاهز محلياً في `.github/workflows/build-apk.yml`.
- أمن مفتاح التوقيع (`nabd-release-key.jks` + كلمة المرور في git) — مؤجل (الريبو خاص).
- اختبار الـAPK الجديد على الجهاز.

---

## جلسة سابقة (15 أغسطس 2026): إصلاح المشروع محلياً + استعادة تحميل الـAPK

### المشكلة: "التطبيق على الموبايل توقف"
- **السبب:** تكامل Vercel مع git ينشر تلقائياً مع كل رفع للكود (`git push`). النشر القادم من git **لا يحتوي الـAPK** لأنه متجاهل في git (`*.apk`) → أصبح `/nabd-al-madina.apk` يعيد 404 → توقف تحميل/تحديث التطبيق.
- **الإصلاح الفوري:** إعادة نشر عبر CLI (`vercel --prod`) → النشر `l4xb6zjai` يضم الـAPK → عاد 200 (27,860,253 بايت).

### الإصلاح المحلي (كان المشروع لا يعمل)
- الأسباب: `node_modules` تالف (ملفات next ناقصة + ثنائي SWC + framer-motion) + خادم إنتاج قديم يحتكر بورت 3000 + عميل Prisma غير مولّد.
- الإصلاح: حذف كامل وإعادة `npm install` + `prisma generate` + إعادة تشغيل → الموقع يعمل محلياً على `localhost:3000` (home/products/categories كلها 200).
- خطأ ذاتي تم اكتشافه: `cmd /c "npm install *> log"` كان يمرر `*` لـnpm → خطأ `*@*`؛ يُستدعى عبر `npm.cmd`.

### متبقٍ
- **قرار ضروري من المالك:** منع نشر git من حذف الـAPK مستقبلاً:
  - (أ) رفع الـAPK في git (الرفع فشل هنا HTTP 408 لملف 27MB — يمكن رفعه من جهاز المالك)، أو
  - (ب) تعطيل تكامل Vercel مع git من لوحة التحكم (يُبقي نشر CLI فقط)، أو
  - (ج) CI/CD ينشر الـAPK كـGitHub Release.
- أمن مفتاح التوقيع (`nabd-release-key.jks` + كلمة المرور مكشوفة في git).
- رفع ملف CI/CD (`workflow` scope في التوكن).
- اختبار الـAPK الجديد على الجهاز.
- التنظيف: نصوص/سجلات مؤقتة في `D:\temp\opencode` و`dev-server.log`/`npm-install.log`/`deploy*.log` في جذر المشروع.

---

## جلسة سابقة (15 أغسطس 2026): توحيد الجلسة ويب↔موبايل

### المشكلة
حساب موقع الويب (`useUIStore.currentUser`) منفصل عن حساب واجهة الموبايل (`mobile_user`) — لو سُجّل الدخول في الويب وفتحت واجهة الموبايل تظهر كضيف، وتختل مفاضل الموبايل.

### الإصلاح (منشور + APK معاد بناؤه)
- مصدر الحقيقة الوحيد للجلسة = `useUIStore.currentUser`.
- `sync-bridge.ts`: دالة جديدة `syncWebUserToMobile(user)` — تنسخ مستخدم الويب للموبايل (مع صيغة هاتف محلية `0...` عبر `toLocalPhone` المصدَّر الآن) وتحوّل شاشة الموبايل إلى `main` إن كانت شاشة تسجيل.
- `ui-store.login`: يستخدم الدالة بدل الكتلة الداخلية.
- `ui-store.rehydrate`: عند نجاح التحقق من الجلسة يزامن المستخدم مع الموبايل.
- `mobile-store.initMobileStore`: يتبنى مستخدم الويب إن لم يوجد مطابق، ويجلب بياناته (بروفايل/عناوين/طلبات/مفضلة/سلة) بناءً على المستخدم الفعلي.

### النشر
- Vercel: النشر `4q44yqtur` READY ومرتبط بالاسم `nabdh-almadina.vercel.app`.
- الـAPK أُعيد بناؤه (9:34 ص، JDK 21) ونُشر — `Content-Length: 27860253` (200) من `/nabd-al-madina.apk`.

### أدوات مؤقتة
- `D:\temp\opencode\deploy*.log`, `D:\temp\opencode\apk-head.log` (سجلات نشر/فحص).

---

## جلسة سابقة (14 أغسطس 2026): إصلاح مزامنة المفضلة

### المشكلة
منتج يُضاف للمفضلة على موقع الويب لا يظهر في مفضلة الموبايل، والمزامنة بين الطرفين معطلة.

### الأسباب الجذرية (3)
1. **الويب:** زر القلب كان يرسل `POST /api/favorites/toggle` (تبديل حالة الخادم). عند انحراف الحالة المحلية عن الخادم (مزامنة/جهاز آخر/تخزين قديم) كانت "الإضافة" تحذف من الخادم → العداد 1 والصفحة فارغة.
2. **الموبايل:** شاشة المفضلة كانت تعرض فقط منتجات أول 20 في التغذية، و`cleanupOrphanedFavorites` كان يحذف المفاضل خارجها (خاصة الضيوف).
3. **الـAPK:** كان يعمل بكود قديم خالٍ من الإصلاحات.

### الإصلاحات (كلها منشورة على Vercel)
- `favorites-store.ts` (ويب): نية صريحة `POST` إضافة / `DELETE` إزالة بدل toggle؛ `syncIds` لم يعد يُعلّم تعديلاً محلياً؛ `clearFavorites` يدفع للخادم.
- `api/favorites/route.ts`: `POST` أصبح idempotent عبر `createMany skipDuplicates`.
- `mobile-store.ts`: حالة `favoriteProducts` تُجلب من `/api/favorites?includeProducts=true` بكل التفاصيل؛ للضيوف جلب بالمعرّف من `/api/products/[id]` العام؛ أُزيل الاستدعاء المدمر لـ`cleanupOrphanedFavorites` من التهيئة.
- `favorites-screen.tsx`: تعرض `favoriteProducts` بدل `products.filter(...)` + تحديث عند فتح التبويب.
- `sync-bridge.ts` + `mobile-app.tsx`: مزامنة ويب↔موبايل + تمرير `favoriteProducts`.

### الـAPK
- أُعيد بناؤه بالكود الجديد عبر **JDK 21** (الافتراضي 17 يفشل بـ`invalid source release: 21`).
- مسار البناء: `D:\temp\opencode\apk-src\apk-build` (سكربت `apk:release`).
- ملف APK المثبّت: `android\app\build\outputs\apk\release\app-release.apk`.
- نُسخ إلى `public/nabd-al-madina.apk` في الريبو الحي وهو متاح للتحميل من:
  `https://nabdh-almadina.vercel.app/nabd-al-madina.apk`

### النشر والحسابات
- المشروع: Vercel `hoorperfum-2998s-projects/nabdh-almadina` → `https://nabdh-almadina.vercel.app`
- قاعدة الإنتاج: **Supabase** (المشروع `bqcymuoednrbtdywwmwz`) عبر `SUPABASE_DATABASE_URL`.
- حساب الإدارة: بيانات الاعتماد مُدارة عبر مدير أسرار خارجي ولا تُوثَّق في المستودع (كلمة المرور القديمة أُبطلت بتدوير 2026-08-22).
- GitHub: `seraj127/nabdh-almadina` — آخر رفع `bcc529e` (مزامنة المفضلة والإعدادات).
- الفحص الصحي: جميع نقاط API تعمل 200.

### مهم للاختبار
- المفضلة تُخزَّن على الخادم **للمستخدمين المسجّلين فقط**؛ إضافة الضيف تبقى محلية على الجهاز.
- لاختبار المزامنة: سجّل الدخول بنفس الحساب في الموقع والـAPK الجديد ثم أضف مفضلة من الويب.
- الـAPK الأصلي يتزامن عبر مؤقت 5 دقائق أو عند استئناف التطبيق.

### أدوات مؤقتة (تُنظَّف عند الانتهاء)
- `D:\temp\opencode\test-fav-intent.js`, `health-check.js`, `test-fav-toggle.js`, `test-login.json`, `fav-inspect*.js`, `fav-prod*.js`.

### إصلاح 3 — لوحة المعاينة تظهر شاشة بيضاء (حرج)
- **العطل:** لوحة المعاينة (Preview Panel) تعرض صفحة بيضاء فارغة.
- **التشخيص:** الخادم يرسل HTML (GET / 200) لكن صفر طلبات لمكوّنات JS — المتصفح يرفض عرض الإطار أصلاً بسبب `X-Frame-Options: DENY` التي كانت تُرسل في كل الردود، ولوحة المعاينة تعرض التطبيق داخل iframe.
- **الإصلاح:** في وضع التطوير: حذف `X-Frame-Options` + `frame-ancestors 'self' *`؛ الإنتاج يبقى صارماً (DENY + قائمة space-z.ai). كما وُسّعت `allowedDevOrigins` بعناوين المعاينة الحالية والنمط العام.
- **التحقق:** محاكاة iframe عبر HTTP — التطبيق يعرض بالكامل داخل الإطار.
