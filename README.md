# نبض المدينة | Nabdh Al-Madina

منصة تجارة إلكترونية متكاملة — متجر ويب، لوحة تحكم، تطبيق جوال، ومساعد ذكي.

## المميزات

- **متجر ويب** (Next.js 16) — تصفح المنتجات، سلة الشراء، الطلبات، المفضلة، الدفع
- **مساعد ذكي (AI)** — مساعد تسوق ثنائي اللغة (عربي/إنجليزي) عبر `z-ai-web-dev-sdk` مع ردود احتياطية
- **تطبيق جوال** (Capacitor + React Native Web) — تجربة محمولة كاملة + PWA
- **لوحة تحكم** — إدارة المنتجات، الطلبات، المخزون، الكوبونات، العملاء، الشحن، التقارير المالية
- **مزامنة لحظية** — خدمة Socket.IO مستقلة (منفذ 3004) لإشعارات الطلبات واللوحة
- **نظام شحن** — شركات شحن، مناطق توصيل، تتبع شحنات
- **نقاط ومكافآت** — برنامج ولاء للعملاء

## التقنيات

- **Frontend:** Next.js 16, React 19, Tailwind CSS 4, shadcn/ui
- **Backend:** Next.js API Routes, Prisma ORM
- **Database:** SQLite (تطوير) / PostgreSQL (إنتاج) عبر Supabase
- **Mobile:** Capacitor 8, Expo, React Native Web
- **Other:** Zustand, React Query, Socket.IO, Recharts, z-ai-web-dev-sdk

## التشغيل

### 1. متغيرات البيئة (`.env`)

```bash
DATABASE_URL=file:./db/custom.db     # SQLite للتطوير
JWT_SECRET=<64-hex>                  # إلزامي، 32 حرفاً على الأقل
SEED_ADMIN_PASSWORD=<16+ chars>      # لكلمة مرور مدير الـ seed فقط
```

للتوليد الآمن:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # JWT_SECRET
```

### 2. التثبيت والتشغيل

```bash
bun install
bun run db:generate   # توليد عميلي Prisma (sqlite + postgresql)
bun run db:push       # إنشاء/مزامنة قاعدة البيانات
bun run db:seed       # بيانات تجريبية: 143 منتجاً، 23 فئة، حساب مدير
bun run dev           # خادم التطوير على :3000
```

### 3. الخدمات المصغّرة (mini-services)

| الخدمة | المنفذ | الوصف |
| ------ | ------ | ------ |
| `mini-services/sync-service` | 3004 | Socket.IO — مزامنة لحظية (يتطلب `JWT_SECRET`) |
| `mini-services/download-service` | 3031 | توفير ملفات تنزيل (APK/الأرشيف) من `public/` |

```bash
cd mini-services/sync-service && bun install && bun run dev
cd mini-services/download-service && bun run dev
```

> الواجهة تتصل بالمزامنة عبر `io('/?XTransformPort=3004')` (بوابة Caddy).

### 4. حساب المدير (بعد الـ seed)

- الهاتف: `+218910000000` (أو `0910000000` في لوحة التحكم)
- كلمة المرور: قيمة `SEED_ADMIN_PASSWORD` في `.env`
- الوصول: قائمة الحساب ← «لوحة التحكم» (تسجيل دخول منفصل بخدمة المشرف)

## ملاحظات البيئة المقيدة (ذاكرة محدودة)

- `next.config.ts`: في وضع التطوير، تعطيل source maps + `webpackMemoryOptimizations` + `onDemandEntries` محدود — يبقي الخادم تحت ~1.7GB RSS (بدونها يُقتل بـ OOM عند ~2.7GB).
- سكربت `dev` يضبط `--max-old-space-size=1024` لفرض GC مبكر.
- CSP: يسمح بـ `unsafe-eval` في التطوير فقط (react-refresh/HMR يحتاجه)؛ الإنتاج يبقى صارماً.

## النسخة الجوالة (APK)

```bash
npm run apk:debug    # بناء APK للاختبار
npm run apk:release  # بناء APK للإنتاج
```

## المجلدات الرئيسية

| المسار | الوصف |
| ------ | ------ |
| `src/app` | صفحة SPA الرئيسية + `api/` (نقاط API) |
| `src/components/store` | مكونات المتجر |
| `src/components/mobile` | مكونات التطبيق الجوال |
| `src/components/admin` | لوحة التحكم |
| `src/lib` | المكتبات (db, jwt, i18n...) |
| `prisma` | مخطط قاعدة البيانات والبذور |
| `mini-services` | خدمات Socket.IO والتنزيل |
| `docs` | وثائق المشروع وقراراته المعمارية |
