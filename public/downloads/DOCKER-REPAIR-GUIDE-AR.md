# دليل إصلاح Docker Desktop وإكمال البيئة — نبض المدينة

## الحدود بصراحة
- محرك Docker Desktop يعمل على **جهازك**؛ لا يمكن إصلاحه من صندوق العمل إطلاقًا. هذا الدليل + السكربت هما "يدك" على جهازك.
- كل ما عدا ذلك (الملفات، البصمات، الحزمة، الحالة) جهّزته وتحققت منه من الصندوق.

## الخطوة 1 — التشخيص (قراءة فقط، لا يغيّر شيئًا)
```powershell
powershell -ExecutionPolicy Bypass -File .\fix-docker-desktop.ps1
```
افحص المخرجات: أي سطر **أحمر** انسخه كاملًا وأرسله للتحليل. أهم بنود التشخيص: حالة WSL والنواة، distro باسم docker-desktop، خدمتا LxssManager و com.docker.service، فحص VT-x/AMD-V من BIOS، مساحة القرص، محول WL، آخر 20 سطرًا من dockerd.log.

## الخطوة 2 — الإصلاح الموجّه (كل خطوة خلف تأكيد)
```powershell
powershell -ExecutionPolicy Bypass -File .\fix-docker-desktop.ps1 -ApplyFixes
# أضف -Yes للتشغيل دون استفسارات
```
الترتيب الآمن المطبق: (1) `wsl --shutdown` + إعادة Docker Desktop وانتظار حتى 180 ثانية ← (2) `wsl --update` ← (3) بدء com.docker.service ← (4) تفعيل ميزات Windows (مدير + إعادة تشغيل).
**لا ينفذ السكربت أبدًا**: Clean/Purge data (بند يدوي أخير لك وحدك)، ولا يلمس مستودعك أو نسختك الاحتياطية.

## الخطوة 3 — إثبات الجاهزية
ينفذها السكربت تلقائيًا: `docker version` ثم `docker run --rm hello-world`. نجاح hello-world = المحرك سليم.

## الخطوة 4 — PostgreSQL المحلي (بعد شفاء المحرك)
```
docker compose -f docker-compose.postgres.yml up -d
docker compose -f docker-compose.postgres.yml ps
```
سلسلة الاتصال لـ schema.postgresql.prisma:
```
postgresql://nabdh:nabdh-local-dev@localhost:5432/nabdh?schema=public
```
إدارة الحاوية: `docker exec -it nabdh-postgres psql -U nabdh -d nabdh` — الإيقاف مع حفظ البيانات: `docker compose ... down`.
**بوابة M-16 سارية**: دفع السكيمة إلى PostgreSQL مجمد خلف قرارك: `SUPABASE_DATABASE_URL=...` و `SUPABASE_PUSH_CONFIRM=yes` ثم `bun run db:push:supabase`. لا يُنفذ من الصندوق دون قرار صريح.

## النسخة الاحتياطية
جاهزة عندك. لخطوات الاسترجاع الدقيقة أبلغني بصيغتها: ملف SQLite (db/*.db) أم dump لـ PostgreSQL (pg_dump) أم حزمة Git.

## مسار مستقل: دفع الـ 7 commits (الطريق أ)
لا صلة له بـ Docker. الحزمة: `fix-p0-prisma7-7commits-2026-12-22.bundle` (رأسها 22417e5، تتطلب 4d0536a). الدفع من جهازك بـ `--ff-only` فقط. المراجع البعيدة عند آخر فحص: fix/p0-critical-repairs = 4d0536a، main = f6b887b.

## البصمات (SHA256)
- fix-docker-desktop.ps1: d4bc8e76bbcb53e77c4fa526426d9b183ccffb99497d7c5cb5428fcc8a29c4f4
- docker-compose.postgres.yml: d369a7f7fcca21c9423512728a052206faa37d71c2e73650bc5ae5db4ed6d2bd
- fix-p0-prisma7-7commits-2026-12-22.bundle: 7871bdea584117c738846e73ea053473b54285558b9b09d8aae82e1783906f2e
- تحقق على جهازك: `Get-FileHash .\<الملف> -Algorithm SHA256`
