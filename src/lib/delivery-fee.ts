import { db } from '@/lib/db'

/**
 * ─── وحدة التحكيم المشتركة لرسوم التوصيل (C-1 / §5.1) ───────────────
 *
 * هذه هي الوحدة الوحيدة المسموح بها لاشتقاق رسوم التوصيل. كل مسار
 * إنشاء طلب (عميل عبر /api/orders، ومسار admin/seed) يجب أن يمر عبرها.
 * لا يجوز لأي مسار تضمين منطق بديل أو تجاوزها (قرار مالك معتمد).
 *
 * قواعد القرار (§5.5 + §3 — قرارات لا تُعاد فتحتها):
 *   1. الرسوم تُشتق خادمياً من جدول DeliveryZone فقط — لا تُقبل أبداً
 *      قيمة من العميل، ولا يوجد أي مسار «توصيل مجاني».
 *   2. بوابة العدّ القانونية: تُعدّ كل السجلات المطابقة للهوية القانونية
 *      الكاملة (normalize(city), areaKey|null) — بما فيها السجلات غير
 *      المفعّلة (disabled) — لأن تكرار الهوية القانونية هو تلوث بيانات
 *      يجب أن يُرفض صراحةً لا أن يُحلّ صامتاً:
 *        = 0  → ZONE_NOT_FOUND (أو CITY_AREA_CONFLICT إن كان الحي
 *               مسجلاً تحت مدينة أخرى)
 *        = 1  → السجل الوحيد يُعتمد؛ إن كان غير مفعّل → ZONE_INACTIVE
 *        > 1  → ZONE_AMBIGUOUS (فشل مغلق — لا اختيار صامت)
 *   3. الرسم النهائي يجب أن يكون رقماً منتهياً و strictly > 0 — أي
 *      قيمة 0 أو سالبة أو NaN أو Infinity في جدول الأسعار تُعامل
 *      كتلف في بيانات الخادم → FEE_CONFLICT (رفض).
 *   4. فشل قراءة قاعدة البيانات → رفض صريح (fail-closed)، لا يُسمح
 *      أبداً بنجاحٍ برسمٍ غير محدد.
 *   5. عمود freeAbove يُتجاهل عمداً في كل حساب رسوم (لا توصيل مجاني
 *      تحت أي ظرف — §3).
 *
 * عقد الأخطاء (§5.6) — سبع فئات مميزة، ولا يُعاد «نجاح» بدون رسم:
 *   STRUCTURAL_ERROR | ADDRESS_MISSING | ZONE_NOT_FOUND | ZONE_INACTIVE
 *   | ZONE_AMBIGUOUS | CITY_AREA_CONFLICT | FEE_CONFLICT | DB_READ_FAILED
 */

// ─── التطبيع (Normalization) — حتمي، يُطبَّق على الجانبين ────────────────
// أمثلة مدخلات → مخرجات (إثبات أن الاختلافات المسموح دمجها كتابيةٌ
// لنفس الاسم ولا تدمج أسماء مناطق مختلفة):
//   'تـَطَـوِيل'     → 'تطويل'   (حذف التطويل والتشكيل — نفس الاسم)
//   'آلـمـراكز'     → 'المراكز' (توحيد الألف وأحرف المدة — نفس الاسم)
//   '  TaJouRa  '   → 'tajoura' (طيّ المسافات وصغر الحالة اللاتينية)
//   'المركز' ≠ 'المراكز' — لا يوجد أي تحويل يدمج حرفاً داخل الاسم،
//   لذا التطبيع لا يمكنه دمج اسمي منطقتين مختلفتين.
export function normalizeZoneText(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .replace(/[\u0640]/g, '') // تطويل
    .replace(/[\u064B-\u065F\u0670]/g, '') // تشكيل عربي
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627') // أ إ آ ٱ → ا
    .replace(/\u0649/g, '\u064A') // ى → ي
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// ─── عقد النتائج ────────────────────────────────────────────────────

export type DeliveryFeeErrorCode =
  | 'STRUCTURAL_ERROR'
  | 'ADDRESS_MISSING'
  | 'ZONE_NOT_FOUND'
  | 'ZONE_INACTIVE'
  | 'ZONE_AMBIGUOUS'
  | 'CITY_AREA_CONFLICT'
  | 'FEE_CONFLICT'
  | 'DB_READ_FAILED'

export interface DeliveryFeeResolved {
  ok: true
  fee: number
  zone: {
    id: string
    nameAr: string
    nameEn: string
    city: string
    area: string | null
    estimatedDays: number
  }
}

export interface DeliveryFeeRejected {
  ok: false
  code: DeliveryFeeErrorCode
  httpStatus: number
  messageAr: string
}

export type DeliveryFeeResolution = DeliveryFeeResolved | DeliveryFeeRejected

const MESSAGES: Record<DeliveryFeeErrorCode, { status: number; ar: string }> = {
  STRUCTURAL_ERROR: { status: 400, ar: 'بيانات العنوان غير صالحة' },
  ADDRESS_MISSING: { status: 400, ar: 'عنوان التوصيل غير مكتمل — المدينة مطلوبة لتحديد رسوم التوصيل' },
  ZONE_NOT_FOUND: { status: 400, ar: 'التوصيل غير متاح لهذه المنطقة حالياً — لا توجد منطقة توصيل مطابقة' },
  ZONE_INACTIVE: { status: 400, ar: 'التوصيل غير متاح لهذه المنطقة حالياً — منطقة التوصيل غير مفعّلة' },
  ZONE_AMBIGUOUS: { status: 400, ar: 'مطابقة غامضة لمنطقة التوصيل — حدد المدينة/المنطقة بدقة' },
  CITY_AREA_CONFLICT: { status: 400, ar: 'الحي المحدد لا يتبع هذه المدينة — تحقق من المدينة والحي' },
  FEE_CONFLICT: { status: 500, ar: 'رسوم التوصيل للمنطقة غير صالحة — خطأ في جدول الأسعار' },
  DB_READ_FAILED: { status: 500, ar: 'تعذر قراءة مناطق التوصيل — تم رفض الطلب احتياطاً' },
}

function reject(code: DeliveryFeeErrorCode): DeliveryFeeRejected {
  return { ok: false, code, httpStatus: MESSAGES[code].status, messageAr: MESSAGES[code].ar }
}

// ─── جلب كل مناطق التوصيل (النشطة وغير النشطة) ───────────────────────
// البوابة القانونية تعدّ السجلات غير المفعّلة أيضاً، فلا يجوز التصفية
// هنا. فشل القراءة = فشل مغلق (رفض صريح).
export async function fetchAllDeliveryZones() {
  try {
    return { ok: true as const, zones: await db.deliveryZone.findMany({}) }
  } catch (error) {
    console.error('[DELIVERY_FEE] zone read failed:', error)
    return { ok: false as const }
  }
}

interface ZoneRecord {
  id: string
  nameAr: string
  nameEn: string
  city: string
  area: string | null
  fee: any
  estimatedDays: number
  isActive: boolean
}

/** مفتاح هوية الحي للمنطقة: منطقة بدون area تعني تغطية المدينة كاملة (null). */
function zoneAreaKeys(zone: ZoneRecord): string[] {
  const areaKey = normalizeZoneText(zone.area)
  // مساحات الاسم (nameAr/nameEn) تُطابق فقط عند إرسال العميل اسم
  // المنطقة كحي — نفس سلوك الواجهة القائم. لا يوجد fuzzy/contains.
  const nameAr = normalizeZoneText(zone.nameAr)
  const nameEn = normalizeZoneText(zone.nameEn)
  const keys = new Set<string>()
  if (areaKey) keys.add(areaKey)
  if (nameAr) keys.add(nameAr)
  if (nameEn) keys.add(nameEn)
  return [...keys]
}

/**
 * التحكيم الصافي (pure) — قابل للاختبار بدون قاعدة بيانات.
 * zones يجب أن تحتوي كل السجلات (نشطة وغير نشطة).
 */
export function resolveDeliveryFeeFromZones(
  zones: ZoneRecord[],
  input: { city?: string | null; area?: string | null }
): DeliveryFeeResolution {
  const cityRaw = input.city
  if (typeof cityRaw !== 'string' || cityRaw.trim() === '') {
    return reject('ADDRESS_MISSING')
  }
  const cityKey = normalizeZoneText(cityRaw)
  if (!cityKey) return reject('ADDRESS_MISSING')

  const areaRaw = typeof input.area === 'string' ? input.area : ''
  const addrAreaKey = normalizeZoneText(areaRaw)

  // بوابة العدّ القانونية: كل السجلات المطابقة (مفعّلة أو لا).
  const candidates = zones.filter((zone) => {
    if (normalizeZoneText(zone.city) !== cityKey) return false
    const zoneArea = normalizeZoneText(zone.area)
    if (!zoneArea) return true // منطقة تغطي المدينة كاملة
    if (!addrAreaKey) return false // للعنوان حي محدد — تغطية المدينة فقط لا تكفي
    return zoneAreaKeys(zone).includes(addrAreaKey)
  })

  if (candidates.length === 0) {
    // تمييز «حي يتبع مدينة أخرى» عن «منطقة غير معروفة» (§5.6).
    if (addrAreaKey) {
      const otherCity = zones.find(
        (z) => normalizeZoneText(z.city) !== cityKey && zoneAreaKeys(z).includes(addrAreaKey)
      )
      if (otherCity) return reject('CITY_AREA_CONFLICT')
    }
    return reject('ZONE_NOT_FOUND')
  }

  if (candidates.length > 1) {
    return reject('ZONE_AMBIGUOUS')
  }

  const zone = candidates[0]
  if (!zone.isActive) {
    return reject('ZONE_INACTIVE')
  }

  // §5.5: finite و strictly > 0 — لا توصيل مجاني تحت أي ظرف.
  const fee = Number(zone.fee)
  if (!Number.isFinite(fee) || fee <= 0) {
    console.error('[DELIVERY_FEE] invalid fee on active zone', {
      zoneId: zone.id,
      fee: String(zone.fee),
    })
    return reject('FEE_CONFLICT')
  }

  return {
    ok: true,
    fee,
    zone: {
      id: zone.id,
      nameAr: zone.nameAr,
      nameEn: zone.nameEn,
      city: zone.city,
      area: zone.area ?? null,
      estimatedDays: zone.estimatedDays,
    },
  }
}

/**
 * نقطة الدخول الموحّدة لكل مسارات إنشاء الطلبات.
 * تقرأ كل المناطق (fail-closed) ثم تحكّم عبر البوابة القانونية.
 */
export async function resolveDeliveryFee(input: {
  city?: string | null
  area?: string | null
}): Promise<DeliveryFeeResolution> {
  const fetched = await fetchAllDeliveryZones()
  if (!fetched.ok) {
    return reject('DB_READ_FAILED')
  }
  return resolveDeliveryFeeFromZones(fetched.zones as ZoneRecord[], input)
}
