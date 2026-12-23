# حزمة دفع ترحيل Prisma 7 — فرع fix/p0-critical-repairs

التاريخ: 22 ديسمبر 2026 — المستودع: seraj127/nabdh-almadina

## محتوى الحزمة

`fix-p0-prisma7-7commits-2026-12-22.bundle` يحتوي على Commits ترحيل Prisma 7 السبعة **بنفس SHAs المحلية تماماً** (git bundle أصلي — لا يعيد إنشاء Commits ولا يغير هويتها):

| # | SHA | الموضوع |
|---|-----|---------|
| 1 | 7e99f8b2613a1197fa491a2c7b4dcfc4475a2dcc | docs: record phase-1 baseline verification report (2026-12-22) |
| 2 | 5e15b854d8f8d3752fe79c5ecb0c43e91217e90b | fix(deps): upgrade Prisma family to 7.10.1 with runtime driver adapters |
| 3 | 8b31baee9a207813e8b04f6edfabe62e75db9b3d | feat(prisma): add Prisma 7 config files; move URLs out of schemas |
| 4 | 723e6504cc7db710b675958e5a3e2afd6d0d07b3 | feat(db): rebuild client construction on Prisma 7 driver adapters |
| 5 | e31be29b4530b1f23d0f7e95854b0870de369435 | test: adapt integration test to Prisma 7 CLI; recover the PG-isolated suite |
| 6 | 7f61cec48ba94923eebdf19e26fa7e89bc82542d | ci: drop removed --skip-generate flag from the isolated-db push step |
| 7 | 22417e5a0b7e23eb66d49c0ad51ab88157430b18 | docs: record phase-3 Prisma 7 migration execution report and readiness addendum |

- الأساس المطلوب (يمتلكه المستنسخ الحالي): `4d0536a477ac197c70350e7260443f0840763ad5`
- رأس الفرع بعد الدفع: `22417e5a0b7e23eb66d49c0ad51ab88157430b18`
- SHA256 للحزمة: `7871bdea584117c738846e73ea053473b54285558b9b09d8aae82e1783906f2e`
- الدفع Fast-forward خالص (0 خلف / 7 أمام) — **لا force push، لا تعديل على main**

## خطوات الدفع من بيئة المالك

```bash
# 1) التحقق من سلامة التنزيل (يجب أن يطابق المجموع أعلاه)
sha256sum fix-p0-prisma7-7commits-2026-12-22.bundle

# 2) داخل مستنسخك المحلي للمستودع
git clone https://github.com/seraj127/nabdh-almadina.git   # أو مستنسخك القائم
cd nabdh-almadina
git checkout fix/p0-critical-repairs
git rev-parse HEAD
# يجب أن يطابق: 4d0536a477ac197c70350e7260443f0840763ad5

# 3) تطبيق الحزمة (تحافظ على SHAs حرفياً)
git fetch /مسار/fix-p0-prisma7-7commits-2026-12-22.bundle fix/p0-critical-repairs
git merge --ff-only FETCH_HEAD
git rev-parse HEAD
# يجب أن يطابق: 22417e5a0b7e23eb66d49c0ad51ab88157430b18

# 4) الدفع
git push origin fix/p0-critical-repairs
```

## ما يُتوقع من GitHub Actions بعد الدفع

بناءً على تشغيل CI لآخر رأس (4d0536a — run 51133218196) وعلى التحقق المحلي بمطابقة CI على الرأس الجديد:

- كل الخطوات ناجحة **باستثناء** خطوة "Run critical regression tests" — بسبب اختبارا forgot-password المحميين المعروفين (عقد الاختبار بانتظار قرار المالك).
- بوابات الالتزام التلقائي (unaffected tests 405/405، TypeScript صفر أخطاء، production build) ناجحة محلياً بنفس أوامر CI.
- قد يلتزم روبوت github-actions تلقائياً ترقيعاً لـ package-lock.json على الفرع — هذا سلوك workflow معتمد في المشروع.
- الوركفلو التي ستعمل على هذا الدفع: `repair-branch-checks.yml` و `dependency-diagnostics.yml`.

## خيار بديل: دفع مباشر من الوكيل

إذا رغبت في أن يدفع الوكيل مباشرة من صندوق العمل، ضع توكن GitHub (نطاق `repo` يكفي) في ملف خارج المحادثة:

```bash
# داخل صندوق العمل (لا تلصق التوكن في المحادثة أبداً)
cat > /home/z/.github-push-token <<< 'TOKEN_هنا'
```

ثم اطلب من الوكيل الدفع؛ سيقرأ التوكن من الملف وقت الدفع فقط دون طباعته أو تخزينه في أي مكان آخر، وسيتحقق من Actions فوراً بعدها.

## القيود المحفوظة في هذه الحزمة

- لا تغيير على main — الحزمة تمتد من رأس فرع الإصلاح الحالي فقط.
- لا force push — التطبيق fast-forward حصراً (أي تحرك لرأس الفرع عن 4d0536a سيفشل الدفع بأمان).
- الاختبار المحمي `src/app/api/auth/forgot-password/route.test.ts` **غير معدل** (مطابق لبايتات نسخة الأصل).
- تغييرات Refund/EzonePay غير مضمنة إطلاقاً (محتجزة في بيئة العمل بانتظار التدقيق المستقل).
- لا أسرار في أي Commit: كل الاتصالات عبر متغيرات بيئة، فحص كامل للـ diff أجري قبل تجهيز الحزمة.
