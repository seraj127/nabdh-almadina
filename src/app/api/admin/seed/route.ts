import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireAdmin, getSessionUser } from '@/lib/auth-utils'
import { fetchAllDeliveryZones, resolveDeliveryFeeFromZones } from '@/lib/delivery-fee'

export const dynamic = "force-dynamic"

/**
 * POST /api/admin/seed — ملء بيانات تجريبية (admin/seed §6 — البنود الستة)
 *
 * هذا المسار ينشئ طلبات Order حقيقية في قاعدة البيانات → هو مسار
 * «طلبات حقيقية» وليس مسار اختبار معزول، لذلك تسري عليه نفس قواعد
 * الرسوم الصارمة:
 *
 *   1. (§6/1) يُعامل كمسار طلبات حقيقي — لا يُعفى من بوابة الرسوم.
 *   2. (§6/2) حُذف نهائياً السطر التاريخي
 *      `const deliveryFee = subtotal > 200 ? 0 : 15` — لا توصيل مجاني
 *      تحت أي ظرف (§3)، ولا رسم من أي مصدر غير وحدة التحكيم المشتركة.
 *   3. (§6/3) الرسم يُشتق عبر src/lib/delivery-fee.ts (وحدة التحكيم
 *      المشتركة §5.1) من عنوان العميل الحقيقي — لا يوجد أي مسار
 *      بديل أو إعفاء مخصص.
 *   4. (§6/4) معطّل افتراضياً (fail-closed): يتطلب ADMIN_SEED_ENABLED=true
 *      صراحةً. تشغيل العلم وحده لا يثبت عزل قاعدة البيانات — يجب أن
 *      تكون قاعدة بيانات تجريبية مخصصة، وإلا فأنت تكتب طلبات وهمية
 *      في بيانات الإنتاج.
 *   5. (§6/5) سجل تشغيل: المشغّل (هوية الجلسة الموثّقة — لا ترويسات)،
 *      عدد المقبول/المرفوض، ويُثبّت في AuditLog.
 *   6. (§6/6) كل الكتابات داخل معاملة واحدة — أي فشل يعني تراجعاً
 *      كاملاً؛ لا بيانات جزئية غير متسقة أبداً. كل عنصر مقبول له
 *      نسب (lineage): رقم الطلب، العميل، المنطقة، مصدر الرسم.
 */

// POST /api/admin/seed - Seed sample data (admin-gated, flag-gated, fail-closed)
export async function POST(request: NextRequest) {
  try {
    const authError = await requireAdmin(request);
    if (authError) return authError;

    // (§6/4) البوابة الأولى: العلم الافتراضي معطّل — فشل مغلق.
    if (process.env.ADMIN_SEED_ENABLED !== 'true') {
      return NextResponse.json(
        {
          error:
            'مسار ملء البيانات معطّل افتراضياً (fail-closed). ' +
            'يشترط تعيين ADMIN_SEED_ENABLED=true صراحةً، ' +
            'ويُشدَّد على أن العلم وحده لا يثبت عزل قاعدة البيانات — ' +
            'استخدم قاعدة بيانات تجريبية مخصصة فقط.',
          code: 'ADMIN_SEED_DISABLED',
        },
        { status: 403 }
      );
    }

    // (§6/5) المشغّل = هوية الجلسة الموثّقة (SEC-05: لا يُثق بـ x-user-id).
    const sessionUser = await getSessionUser(request);
    const operatorId = sessionUser?.userId ?? null;

    const users = await db.user.findMany({ select: { id: true, role: true } })
    const products = await db.product.findMany({
      take: 20,
      select: { id: true, price: true, nameAr: true, nameEn: true, mainImage: true }
    })
    const addresses = await db.address.findMany({ select: { id: true, userId: true, city: true, area: true } })

    if (users.length === 0 || products.length === 0) {
      return NextResponse.json({ error: 'No users or products found' }, { status: 400 })
    }

    const customers = users.filter(u => u.role === 'customer' || u.role === 'CUSTOMER')
    const customerIds = customers.length > 0 ? customers.map(c => c.id) : [users[0].id]

    // (§6/3) قراءة جدول المناطق مرة واحدة قبل المعاملة (فشل مغلق) —
    // التحكيم داخل المعاملة عبر الدالة النقية حتى لا تفتح الوحدة
    // اتصالاً ثانياً أثناء معاملة كتابة مفتوحة.
    const zonesFetch = await fetchAllDeliveryZones()
    if (!zonesFetch.ok) {
      return NextResponse.json(
        { error: 'تعذر قراءة مناطق التوصيل — تم رفض الملء احتياطاً', code: 'DB_READ_FAILED' },
        { status: 500 }
      )
    }
    const allZones = zonesFetch.zones as Parameters<typeof resolveDeliveryFeeFromZones>[0]

    const statuses = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled']
    // §3: طريقة الدفع المعتمدة حالياً هي الدفع عند الاستلام فقط.
    const paymentMethod = 'cod'

    // قيد مخطط قائم: Order.addressId فريد (1:1) — لا يجوز ربط نفس
    // العنوان بأكثر من طلب، بما فيها الطلبات الموجودة مسبقاً. نحمّل
    // العناوين المرتبطة فعلياً قبل البدء، ونحتفظ بالعنوان لتحكيم
    // الرسم في كل الأحوال؛ الربط يحدث للطلبات التي عنوانها حر فقط.
    const existingLinks = await db.order.findMany({ select: { addressId: true } })
    const usedAddressIds = new Set<string>(
      existingLinks.map((o) => o.addressId).filter((a): a is string => Boolean(a))
    )

    // (§6/5 + §6/6) أرقام طلبات بلا تصادم: التشغيل الثاني لنفس المسار
    // لا يجوز أن ينكسر بتصادم أرقام — نحجز أرقاماً حرة مسبقاً.
    const existingOrdNumbers = new Set(
      (
        await db.order.findMany({
          where: { orderNumber: { startsWith: 'ORD-' } },
          select: { orderNumber: true },
        })
      ).map((o) => o.orderNumber)
    )

    // (§6/5 + §6/6) سجل التشغيل والنِسب — تُملأ داخل المعاملة الواحدة.
    const acceptedItems: Array<{
      orderNumber: string
      userId: string
      city: string | null
      area: string | null
      fee: number
      zoneId: string
      source: 'shared-fee-unit'
      operator: string | null
    }> = []
    const rejectedItems: Array<{ userId: string; city: string | null; area: string | null; reason: string; code: string }> = []

    // ── (§6/6) معاملة واحدة لكل الكتابات: أي فشل → تراجع كامل —
    // مهلة مرفوعة (20 ثانية) لأن المعاملة تنفّذ عشرات الجمل دفعة واحدة.
    const createdOrders: any[] = []
    const createdLogs: any[] = []

    const runSummary = await db.$transaction(
      async (tx) => {
      // Create 15 sample orders — الرسم من بوابة التحكيم المشتركة فقط
      for (let i = 0; i < 15; i++) {
        const customerId = customerIds[i % customerIds.length]
        const status = statuses[i % statuses.length]
        // رقم حر: نتصاعد حتى نجد رقماً غير مستخدم (بلا تصادم).
        let seq = 1000 + i
        let orderNumber = `ORD-${String(seq).padStart(6, '0')}`
        while (existingOrdNumbers.has(orderNumber)) {
          seq += 1
          orderNumber = `ORD-${String(seq).padStart(6, '0')}`
        }
        existingOrdNumbers.add(orderNumber)

        const itemCount = Math.min(1 + Math.floor(Math.random() * 4), products.length)
        const orderProducts = products.slice(i % products.length, (i % products.length) + itemCount)

        if (orderProducts.length === 0) continue

        // (§6/3) تحكيم الرسم عبر الوحدة المشتركة من عنوان العميل الحقيقي.
        // لا يوجد حد أدنى يجعل الرسم صفراً، ولا استثناء، ولا مصدر آخر.
        const customerAddress = addresses.find(a => a.userId === customerId)
        const feeResolution = resolveDeliveryFeeFromZones(allZones, {
          city: customerAddress?.city ?? null,
          area: customerAddress?.area ?? null,
        })
        if (!feeResolution.ok) {
          rejectedItems.push({
            userId: customerId,
            city: customerAddress?.city ?? null,
            area: customerAddress?.area ?? null,
            reason: feeResolution.messageAr,
            code: feeResolution.code,
          })
          continue
        }

        let subtotal = 0
        const orderItems = orderProducts.map((product) => {
          const quantity = 1 + Math.floor(Math.random() * 3)
          const price = Number(product.price)
          const total = price * quantity
          subtotal += total
          return {
            productId: product.id,
            nameAr: product.nameAr,
            nameEn: product.nameEn,
            price: price,
            quantity,
            total,
            image: product.mainImage,
          }
        })

        const deliveryFee = feeResolution.fee
        const discount = 0 // لا كوبونات في البيانات التجريبية — لا إعفاءات
        const total = subtotal + deliveryFee - discount
        const fraudScore = i === 7 ? 65 : i === 12 ? 35 : Math.floor(Math.random() * 20)

        const order = await tx.order.create({
          data: {
            userId: customerId,
            orderNumber,
            status,
            paymentMethod,
            paymentStatus: status === 'delivered' ? 'paid' : status === 'cancelled' ? 'refunded' : 'pending',
            subtotal,
            deliveryFee,
            discount,
            total,
            currency: 'LYD',
            fraudScore,
            fraudFlagged: fraudScore >= 50,
            addressId: customerAddress && !usedAddressIds.has(customerAddress.id)
              ? (usedAddressIds.add(customerAddress.id), customerAddress.id)
              : null,
            // (§6/6) نسب داخلي على السجل نفسه: من أنشأه وأي وحدة حسبت الرسم.
            notes: `[admin-seed] operator=${operatorId ?? 'unknown'} fee=zone:${feeResolution.zone.id} amount=${deliveryFee}`,
            items: {
              create: orderItems,
            },
          },
        })

        createdOrders.push(order)
        acceptedItems.push({
          orderNumber,
          userId: customerId,
          city: customerAddress?.city ?? null,
          area: customerAddress?.area ?? null,
          fee: deliveryFee,
          zoneId: feeResolution.zone.id,
          source: 'shared-fee-unit' as const,
          operator: operatorId,
        })

        // (§6/6) تدقيق لكل طلب مقبول — نسب كاملة داخل نفس المعاملة.
        const log = await tx.auditLog.create({
          data: {
            userId: operatorId ?? undefined,
            action: 'admin_seed_order',
            entity: 'Order',
            entityId: order.id,
            details: `[admin-seed] ${orderNumber} — fee ${deliveryFee} from zone ${feeResolution.zone.id} via shared-fee-unit`,
            ip: 'seed',
          },
        })
        createdLogs.push(log)
      }

      // Create additional audit logs (demo activity)
      const logActions = [
        { action: 'create_product', entity: 'Product', details: 'تم إنشاء منتج جديد' },
        { action: 'update_product', entity: 'Product', details: 'تم تحديث بيانات المنتج' },
        { action: 'delete_product', entity: 'Product', details: 'تم حذف منتج' },
        { action: 'update_user', entity: 'User', details: 'تم تحديث بيانات المستخدم' },
        { action: 'create_coupon', entity: 'Coupon', details: 'تم إنشاء كوبون خصم جديد' },
        { action: 'toggle_feature', entity: 'FeatureFlag', details: 'تم تفعيل ميزة تجريبية' },
        { action: 'login', entity: 'Auth', details: 'تسجيل دخول ناجح' },
        { action: 'update_settings', entity: 'SystemSetting', details: 'تم تحديث إعدادات النظام' },
        { action: 'view_dashboard', entity: 'Dashboard', details: 'عرض لوحة التحكم' },
        { action: 'export_data', entity: 'Report', details: 'تصدير تقرير المبيعات' },
      ]

      for (let i = 0; i < logActions.length; i++) {
        const la = logActions[i]
        const log = await tx.auditLog.create({
          data: {
            userId: operatorId ?? customerIds[0],
            action: la.action,
            entity: la.entity,
            entityId: i < products.length ? products[i].id : null,
            details: `[admin-seed] ${la.details}`,
            ip: 'seed',
            createdAt: new Date(Date.now() - (i * 3600000)),
          },
        })
        createdLogs.push(log)
      }

      // Create reviews
      const existingReviews = await tx.review.count()
      if (existingReviews === 0) {
        const reviewData = [
          { rating: 5, title: 'منتج ممتاز', comment: 'جودة عالية جداً وتوصيل سريع', isVerified: true },
          { rating: 4, title: 'جيد جداً', comment: 'المنتج جيد لكن التغليف يحتاج تحسين', isVerified: true },
          { rating: 3, title: 'مقبول', comment: 'المنتج عادي مقارنة بالسعر', isVerified: true },
          { rating: 5, title: 'رائع', comment: 'أنصح به بشدة', isVerified: true },
          { rating: 4, title: 'جيد', comment: 'تجربة ممتعة', isVerified: true },
          { rating: 2, title: 'سيء', comment: 'المنتج لا يتطابق مع الصورة', isVerified: false },
          { rating: 5, title: 'أفضل شراء', comment: 'سأشتري مرة أخرى', isVerified: true },
          { rating: 4, title: 'ممتع', comment: 'تجربة جيدة', isVerified: false },
        ]

        for (let i = 0; i < Math.min(reviewData.length, products.length, customerIds.length); i++) {
          await tx.review.create({
            data: {
              productId: products[i].id,
              userId: customerIds[i % customerIds.length],
              rating: reviewData[i].rating,
              title: reviewData[i].title,
              comment: reviewData[i].comment,
              isVerified: reviewData[i].isVerified,
              isActive: true,
            },
          })
        }
      }

      // Update product ratings
      const productReviewStats = await tx.review.groupBy({
        by: ['productId'],
        _avg: { rating: true },
        _count: { id: true },
        where: { isActive: true },
      })

      for (const stat of productReviewStats) {
        await tx.product.update({
          where: { id: stat.productId },
          data: {
            rating: stat._avg.rating ?? 0,
            reviewCount: stat._count.id,
          },
        })
      }

      // Create wallet and loyalty transactions
      const transactionTypes = ['deposit', 'withdrawal', 'refund', 'cashback', 'adjustment']
      const loyaltyTypes = ['earn', 'redeem', 'expire', 'bonus']

      for (const customerId of customerIds.slice(0, 3)) {
        for (let i = 0; i < 3; i++) {
          await tx.walletTransaction.create({
            data: {
              userId: customerId,
              type: transactionTypes[i % transactionTypes.length] as 'deposit',
              amount: i === 0 ? 100 : i === 1 ? -30 : 15,
              status: 'completed',
              description: `Transaction ${i + 1}`,
            },
          })
          await tx.loyaltyTransaction.create({
            data: {
              userId: customerId,
              type: loyaltyTypes[i % loyaltyTypes.length] as 'earn',
              points: i === 0 ? 50 : i === 1 ? -20 : 10,
            },
          })
        }
      }

      // Create vendors if none exist
      const existingVendors = await tx.vendor.count()
      if (existingVendors === 0) {
        const vendorData = [
          { nameAr: 'متجر الأناقة', nameEn: 'Elegance Store', type: 'RETAILER', commission: 10, phone: '+218911111111', isVerified: true, rating: 4.5, totalSales: 15000 },
          { nameAr: 'العلامة الرسمية', nameEn: 'Official Brand', type: 'BRAND_OFFICIAL', commission: 5, phone: '+218922222222', isVerified: true, rating: 4.8, totalSales: 45000 },
          { nameAr: 'حرفية محلية', nameEn: 'Local Artisan', type: 'LOCAL_ARTISAN', commission: 15, phone: '+218933333333', isVerified: false, rating: 3.9, totalSales: 5000 },
        ]

        for (const vd of vendorData) {
          await tx.vendor.create({
            data: {
              nameAr: vd.nameAr,
              nameEn: vd.nameEn,
              type: vd.type,
              commission: vd.commission,
              phone: vd.phone,
              isVerified: vd.isVerified,
              rating: vd.rating,
              totalSales: vd.totalSales,
              isActive: true,
            },
          })
        }
      }

      // (§6/5) سجل التشغيل الموثّق — داخل نفس المعاملة (كل شيء أو لا شيء).
      const runLog = await tx.auditLog.create({
        data: {
          userId: operatorId ?? undefined,
          action: 'ADMIN_SEED_RUN',
          entity: 'System',
          entityId: null,
          details: JSON.stringify({
            operator: operatorId,
            accepted: acceptedItems.length,
            rejected: rejectedItems.length,
            feeSource: 'shared-fee-unit',
            note: 'flag=ADMIN_SEED_ENABLED; flag does NOT prove DB isolation',
          }),
          ip: 'seed',
        },
      })

        return {
          runLogId: runLog.id,
          reviewsCreated: existingReviews === 0,
          vendorsCreated: existingVendors === 0,
        }
      },
      // مهلة مرفوعة: المعاملة تنفّذ عشرات الجمل دفعة واحدة (§6/6).
      { timeout: 20_000, maxWait: 10_000 }
    )

    // (§6/5) سجل التشغيل في الاستجابة أيضاً — المشغّل والمقبول/المرفوض.
    return NextResponse.json({
      success: true,
      message: 'تم ملء البيانات بنجاح — كل الكتابات داخل معاملة واحدة',
      runLog: {
        operator: operatorId,
        accepted: acceptedItems.length,
        rejected: rejectedItems.length,
        auditRunId: runSummary.runLogId,
      },
      created: {
        orders: createdOrders.length,
        auditLogs: createdLogs.length,
        reviews: runSummary.reviewsCreated ? 8 : 0,
        vendors: runSummary.vendorsCreated ? 3 : 0,
      },
      // (§6/6) نسب كل عنصر مقبول + أسباب كل مرفوض.
      lineage: acceptedItems,
      rejectedItems,
    })
  } catch (error) {
    console.error('[ADMIN_SEED_POST]', error)
    return NextResponse.json(
      { error: 'فشل في ملء قاعدة البيانات — تراجعت المعاملة كاملة؛ لم تُكتب بيانات جزئية', details: String(error) },
      { status: 500 }
    )
  }
}
