/**
 * تصنيف حالة قاعدة البيانات — النموذج الخماسي النهائي (M-03/M-15).
 *
 * ── الحالات الخمس وتعريفاتها الكمية (شاملة ومتنافية) ────────────────
 *  UNINITIALIZED          لا ملف قاعدة (sqlite) أو مخطط غائب عن ملف موجود.
 *  EMPTY                  المخطط قابل للاستعلام وكل الجداول المرجعية صفرية
 *                         (users=0 ∧ products=0 ∧ orders=0).
 *  PARTIAL_DATA           بعض الجداول فيها صفوف لكن المرجعية ناقصة
 *                         (users=0 ∨ products=0 مع وجود صفوف في غيرها) —
 *                         غالباً سيد مقطوع أو استيراد فاشل.
 *  DATA_PRESENT_NO_ORDERS users≥1 ∧ products≥1 ∧ orders=0 — متجر مكتمل
 *                         التجهيز بلا مبيعات بعد (حالة سليمة لمتجر جديد).
 *  DATA_PRESENT           users≥1 ∧ products≥1 ∧ orders≥1 — بيانات أعمال.
 *
 * ── نتيجة سادسة ليست «حالة قاعدة» ─────────────────────────────────
 *  CLASSIFICATION_FAILED  فشل الاتصال/الاستعلام بغير سبب غياب المخطط.
 *  قاعدة ملزمة (M-15): فشل الاتصال أو خطأ في المخطط لا يُصنَّف EMPTY
 *  ولا «تطابقاً ناجحاً» — يعاد كفشل تصنيف صريح مع رسالة الخطأ الأصلية.
 *
 * ── التحولات المسموحة ─────────────────────────────────────────────
 *  UNINITIALIZED → EMPTY                        (db:push / تهيئة مخطط)
 *  EMPTY → PARTIAL_DATA | DATA_PRESENT_NO_ORDERS | DATA_PRESENT   (سيد/استيراد)
 *  PARTIAL_DATA → EMPTY                          (تنظيف كامل بإقرار صريح فقط)
 *  PARTIAL_DATA → DATA_PRESENT_NO_ORDERS | DATA_PRESENT           (إكمال السيد)
 *  DATA_PRESENT_NO_ORDERS → DATA_PRESENT        (أول طلب حقيقي)
 *  أي انتقال تنازلي من DATA_PRESENT لا يكون إلا باستعادة مقصودة موثقة.
 */

import { existsSync, statSync } from 'node:fs'
import { db } from '@/lib/db'

export type DatabaseState =
  | 'UNINITIALIZED'
  | 'EMPTY'
  | 'PARTIAL_DATA'
  | 'DATA_PRESENT_NO_ORDERS'
  | 'DATA_PRESENT'

export type DatabaseStateOrFailure = DatabaseState | 'CLASSIFICATION_FAILED'

export interface DatabaseStateResult {
  state: DatabaseStateOrFailure
  provider: 'sqlite' | 'supabase'
  checkedAt: string
  counts: { users: number; products: number; orders: number }
  fileCreatedAt?: string | null
  recentlyCreated?: boolean
  error?: string
}

/** نافذة «الإنشاء الحديث» التي تُعلَّم مع EMPTY — معلوماتية لا تصنيفية. */
const RECENTLY_CREATED_MS = 48 * 60 * 60 * 1000

function sqliteFilePath(): string | null {
  const url = process.env.DATABASE_URL
  if (!url || !url.startsWith('file:')) return null
  return url.slice('file:'.length)
}

function isSchemaAbsentError(message: string): boolean {
  const m = message.toLowerCase()
  return (
    m.includes('p2021') ||
    m.includes('does not exist') ||
    m.includes('no such table') ||
    m.includes('p2022')
  )
}

export async function classifyDatabase(): Promise<DatabaseStateResult> {
  // التعليق الصريح بالنوع يمنع توسيع 'supabase'|'sqlite' إلى string عند
  // انسيابها إلى خصائص الكائنات (widening) — وبدونه يفشل فحص الأنواع في البناء.
  const provider: DatabaseStateResult['provider'] = process.env.SUPABASE_DATABASE_URL
    ? 'supabase'
    : 'sqlite'
  const base: Pick<DatabaseStateResult, 'provider' | 'checkedAt'> = {
    provider,
    checkedAt: new Date().toISOString(),
  }

  let fileCreatedAt: string | null = null
  let recentlyCreated = false

  if (provider === 'sqlite') {
    const dbPath = sqliteFilePath()
    if (!dbPath || !existsSync(dbPath)) {
      return {
        ...base,
        state: 'UNINITIALIZED',
        counts: { users: 0, products: 0, orders: 0 },
        fileCreatedAt: null,
        recentlyCreated: false,
      }
    }
    try {
      const st = statSync(dbPath)
      fileCreatedAt = st.birthtime.toISOString()
      recentlyCreated = Date.now() - st.birthtime.getTime() < RECENTLY_CREATED_MS
    } catch {
      /* معلوماتي فقط */
    }
  }

  let users = 0
  let products = 0
  let orders = 0
  try {
    ;[users, products, orders] = await Promise.all([
      db.user.count(),
      db.product.count(),
      db.order.count(),
    ])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // M-15: غياب المخطط داخل ملف موجود = غير مهيأة؛ ما عداه فشل تصنيف صريح —
    // كلاهما ليس EMPTY وليس «تطابقاً ناجحاً».
    if (isSchemaAbsentError(message)) {
      return {
        ...base,
        state: 'UNINITIALIZED',
        counts: { users: 0, products: 0, orders: 0 },
        fileCreatedAt,
        recentlyCreated,
        error: `schema absent: ${message}`,
      }
    }
    return {
      ...base,
      state: 'CLASSIFICATION_FAILED',
      counts: { users: 0, products: 0, orders: 0 },
      fileCreatedAt,
      recentlyCreated,
      error: message,
    }
  }

  const counts = { users, products, orders }
  const state: DatabaseState =
    users === 0 && products === 0 && orders === 0
      ? 'EMPTY'
      : users >= 1 && products >= 1
        ? orders === 0
          ? 'DATA_PRESENT_NO_ORDERS'
          : 'DATA_PRESENT'
        : 'PARTIAL_DATA'

  return { ...base, state, counts, fileCreatedAt, recentlyCreated }
}
