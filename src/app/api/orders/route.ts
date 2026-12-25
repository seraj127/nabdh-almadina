import { NextRequest, NextResponse } from 'next/server'
import crypto from 'node:crypto'
import { db } from '@/lib/db'
import { sendEmailToUser } from '@/lib/email'
import { requireAuth } from '@/lib/auth-utils'
import { checkRateLimitIdentity } from '@/lib/rate-limit'
import { initiateEzonePayOrderPayment, resolvePublicOrigin, getEzonePayConfig } from '@/lib/payments/ezonepay'
import { resolveDeliveryFee } from '@/lib/delivery-fee'
import { claimCouponForOrder } from '@/lib/order-side-effects'
import { isDbDeadlock } from '@/lib/order-side-effects'

export const dynamic = "force-dynamic"

// Helper to generate order number: NM-YYYYMMDD-XXXXXX
// F-6 (owner order, round 2): the number is COUNTING-FREE. The former
// count-of-today+1 scheme was a concurrency hazard — two simultaneous
// creations generated the SAME candidate and the loser only survived via
// the P2002 retry (15/15 failures in the review round). Now: date prefix +
// 6 crypto-random base36 chars (36^6 ≈ 2.18e9 space). The unique
// constraint + the ≤5 retry loop below remain the backstop for the
// astronomically unlikely collision.
async function generateOrderNumber(): Promise<string> {
  const now = new Date()
  const dateStr = now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, '0') +
    String(now.getDate()).padStart(2, '0')

  // 32 random bits → 6-7 base36 chars; uppercased for readability.
  const random = crypto.randomBytes(4).readUInt32BE(0).toString(36).toUpperCase()
  return `NM-${dateStr}-${random}`
}

/**
 * I-01: sentinel for hard, user-actionable order-creation conflicts.
 * - INSUFFICIENT_STOCK: the authoritative in-transaction CAS found no
 *   availability (the outer pre-check is only UX — THIS is the oversell
 *   guard).
 * - ORDER_NUMBER_COLLISION: every retry failed to claim a unique daily
 *   sequence number (a concurrent order claimed each candidate).
 */
class OrderCreateConflict extends Error {
  constructor(
    public readonly conflictCode: 'INSUFFICIENT_STOCK' | 'STOCK_CONCURRENT_CHANGE' | 'ORDER_NUMBER_COLLISION',
    message: string
  ) {
    super(message)
    this.name = 'OrderCreateConflict'
  }
}

function isOrderNumberCollision(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === 'P2002' &&
    Array.isArray((err as { meta?: { target?: unknown[] } }).meta?.target) &&
    ((err as { meta?: { target?: unknown[] } }).meta?.target as unknown[]).includes('orderNumber')
  )
}

// ─── I-01/F-6 round 2: in-process creation lock ────────────────────────
// SQLite is a single-writer engine: concurrent interactive transactions
// (BEGIN IMMEDIATE) from the same process busy-retry against each other,
// and under 3-way contention (two checkouts + a session touch) one
// transaction can STARVE past Prisma's 5s connector timeout (P1008/P2028,
// surfaced as a 500 with zero financial effect but a broken checkout).
// An explicit FIFO queue serializes order creations in-process: the loser
// now waits a few milliseconds for the winner's COMMIT, then its
// in-transaction CAS sees the fresh reservation and rejects cleanly with
// 400 INSUFFICIENT_STOCK — the exact F-6 outcome the owner requires.
// (Cross-INSTANCE races under PostgreSQL stay protected by the in-DB CAS
// itself: STOCK_CONCURRENT_CHANGE -> 400 with a full rollback.)
class AsyncMutex {
  private tail: Promise<unknown> = Promise.resolve();
  lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => fn());
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
const orderCreationMutex = new AsyncMutex();

interface OrderItemInput {
  productId: string
  name?: string
  quantity: number
  price?: number
}

interface AddressInput {
  fullName?: string
  phone?: string
  city?: string
  area?: string
  streetAddress?: string
  notes?: string
}

interface CreateOrderBody {
  userId: string
  items: OrderItemInput[]
  addressId?: string
  address?: AddressInput
  paymentMethod?: string
  notes?: string
  couponCode?: string
  // NOTE (Phase 1): client-supplied `deliveryFee` / `discount` are NO LONGER
  // accepted. The delivery fee is derived server-side from an ACTIVE
  // DeliveryZone only; the discount is derived from the coupon only.
}

// GET: Track order by orderNumber OR list orders by userId
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId: authUserId } = authResult;

    const { searchParams } = new URL(request.url)
    const orderNumber = searchParams.get('orderNumber')
    const userId = searchParams.get('userId')
    const countOnly = searchParams.get('countOnly') === 'true'

    // Lightweight count-only endpoint for header stats
    if (userId && countOnly) {
      if (userId !== authUserId) {
        return NextResponse.json(
          { error: 'Forbidden – you can only view your own orders' },
          { status: 403 }
        )
      }
      const count = await db.order.count({ where: { userId } })
      return NextResponse.json({ count })
    }

    // If userId is provided, verify it matches authenticated user
    if (userId) {
      if (userId !== authUserId) {
        return NextResponse.json(
          { error: 'Forbidden – you can only view your own orders' },
          { status: 403 }
        )
      }
      const orders = await db.order.findMany({
        where: { userId },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  nameAr: true,
                  nameEn: true,
                  mainImage: true,
                },
              },
            },
          },
          statusLog: {
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      })

      const transformedOrders = orders.map((order) => ({
        ...order,
        subtotal: Number(order.subtotal),
        deliveryFee: Number(order.deliveryFee),
        discount: Number(order.discount),
        total: Number(order.total),
        items: order.items.map((item) => ({
          ...item,
          price: Number(item.price),
          total: Number(item.total),
        })),
      }))

      return NextResponse.json({ orders: transformedOrders })
    }

    if (!orderNumber) {
      return NextResponse.json(
        { error: 'Order number or userId is required' },
        { status: 400 }
      )
    }

    const order = await db.order.findUnique({
      where: { orderNumber },
      include: {
        items: {
          include: {
            product: {
              select: {
                id: true,
                nameAr: true,
                nameEn: true,
                mainImage: true,
              },
            },
          },
        },
        statusLog: {
          orderBy: {
            createdAt: 'asc',
          },
        },
        address: true,
        shipment: {
          include: {
            carrier: {
              select: {
                id: true,
                nameAr: true,
                nameEn: true,
                code: true,
                trackingUrl: true,
              },
            },
            logs: {
              orderBy: { occurredAt: 'desc' },
              take: 10,
            },
          },
        },
      },
    })

    if (!order) {
      return NextResponse.json(
        { error: 'Order not found' },
        { status: 404 }
      )
    }

    // Verify the authenticated user owns this order
    if (order.userId !== authUserId) {
      return NextResponse.json(
        { error: 'Forbidden – you can only view your own orders' },
        { status: 403 }
      )
    }

    // Convert Decimal fields to numbers
    const transformedOrder = {
      ...order,
      subtotal: Number(order.subtotal),
      deliveryFee: Number(order.deliveryFee),
      discount: Number(order.discount),
      total: Number(order.total),
      items: order.items.map((item) => ({
        ...item,
        price: Number(item.price),
        total: Number(item.total),
      })),
      shipment: order.shipment ? {
        ...order.shipment,
        weight: order.shipment.weight ? Number(order.shipment.weight) : null,
        shippingCost: Number(order.shipment.shippingCost),
        codAmount: Number(order.shipment.codAmount),
        logs: order.shipment.logs?.map((log: any) => ({
          ...log,
          latitude: log.latitude ? Number(log.latitude) : null,
          longitude: log.longitude ? Number(log.longitude) : null,
        })),
      } : null,
    }

    return NextResponse.json({ order: transformedOrder })
  } catch (error) {
    console.error('Error tracking order:', error)
    return NextResponse.json(
      { error: 'Failed to track order' },
      { status: 500 }
    )
  }
}

// POST: Create a new order
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAuth(request);
    if (authResult instanceof NextResponse) return authResult;
    const { userId: authUserId } = authResult;

    // Interim per-instance rate limit (documented limitation — see
    // src/lib/rate-limit.ts).
    const limited = checkRateLimitIdentity(request, `order-create:${authUserId}`, {
      limit: 10,
      windowMs: 60 * 60 * 1000,
    });
    if (limited) return limited;

    const body: CreateOrderBody = await request.json()
    const { items, addressId, address, paymentMethod, notes, couponCode } = body

    // Use authenticated userId instead of body userId
    const userId = authUserId;

    // ── Payment methods (Phase 2 / EzonePay) ────────────────────────
    // COD: يُعالج بالكامل داخل هذا المسار (لا قيد دفع وهمي لطلبه).
    // ezonepay: بوابة اختيارية «معطّلة افتراضياً» (قرار مالك §3 — لا يُفعّل
    // الدفع الإلكتروني إلا بموافقة مستقلة صريحة عبر EZONEPAY_MODE/KEYS).
    // أي طريقة دفع أخرى تُرفض.
    const ALLOWED_PAYMENT_METHODS = ['cod', 'ezonepay']
    if (paymentMethod !== undefined && !ALLOWED_PAYMENT_METHODS.includes(paymentMethod)) {
      return NextResponse.json(
        { error: 'طريقة الدفع غير المدعومة — الدفع عند الاستلام متاح حالياً' },
        { status: 400 }
      )
    }

    // §3 فشل مغلق: الدفع الإلكتروني غير مفعّل افتراضياً — يُرفض الطلب
    // قبل إنشائه بدلاً من إنشاء طلب بلا مسار دفع.
    if (paymentMethod === 'ezonepay') {
      const cfg = getEzonePayConfig()
      if (!cfg.configured) {
        return NextResponse.json(
          { error: 'الدفع الإلكتروني غير مفعّل حالياً — استخدم الدفع عند الاستلام', code: 'EZPAY_DISABLED' },
          { status: 400 }
        )
      }
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: 'Order must contain at least one item' },
        { status: 400 }
      )
    }

    // Validate items
    for (const item of items) {
      if (!item.productId || !item.quantity || item.quantity < 1) {
        return NextResponse.json(
          { error: 'Each item must have a valid productId and quantity' },
          { status: 400 }
        )
      }
    }

    // Check user exists
    const user = await db.user.findUnique({ where: { id: userId } })
    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      )
    }

    // Fetch all products in the order
    const productIds = items.map((item) => item.productId)
    const products = await db.product.findMany({
      where: { id: { in: productIds } },
    })

    // Verify all products exist and are active
    if (products.length !== productIds.length) {
      const foundIds = new Set(products.map((p) => p.id))
      const missingIds = productIds.filter((id) => !foundIds.has(id))
      return NextResponse.json(
        { error: `Products not found: ${missingIds.join(', ')}` },
        { status: 404 }
      )
    }

    // ─── Stock Validation ──────────────────────────────────────────────
    const productMap = new Map(products.map((p) => [p.id, p]))
    for (const item of items) {
      const product = productMap.get(item.productId)!
      const availableStock = product.stock - product.reservedStock
      if (availableStock < item.quantity) {
        return NextResponse.json(
          { error: `Insufficient stock for ${product.nameAr}. Available: ${availableStock}, Requested: ${item.quantity}` },
          { status: 400 }
        )
      }
    }

    // Calculate subtotal and build order items
    let subtotal = 0
    const orderItemsData = items.map((item) => {
      const product = productMap.get(item.productId)!
      const price = Number(product.price)
      const total = price * item.quantity
      subtotal += total

      // Parse images to get the first image for the order item
      let image = product.mainImage || null
      if (!image && product.images) {
        if (typeof product.images === 'string') {
          try {
            const parsed = JSON.parse(product.images)
            const imgs = Array.isArray(parsed) ? parsed : [parsed]
            image = imgs[0] || null
          } catch {
            // keep null
          }
        } else if (Array.isArray(product.images)) {
          image = (product.images as any[])[0] || null
        }
      }

      return {
        productId: product.id,
        nameAr: product.nameAr,
        nameEn: product.nameEn,
        price: product.price,
        quantity: item.quantity,
        total,
        image,
      }
    })

    // ─── Delivery fee: وحدة التحكيم المشتركة (C-1 / §5.1) ──────────────
    // الرسم يُشتق خادمياً عبر src/lib/delivery-fee.ts فقط — بوابة عدّ
    // قانونية على كل السجلات (المفعّلة وغير المفعّلة)، فشل مغلق، لا
    // رسم من العميل، ولا توصيل مجاني تحت أي ظرف (freeAbove متجاهل).
    const feeResolution = await resolveDeliveryFee({
      city: address?.city,
      area: address?.area,
    });
    if (!feeResolution.ok) {
      return NextResponse.json(
        { error: feeResolution.messageAr, code: feeResolution.code },
        { status: feeResolution.httpStatus }
      );
    }
    const deliveryFee: number = feeResolution.fee;

    // ─── Discount from coupon ──────────────────────────────────────────
    let discount = 0
    let appliedCouponId: string | null = null
    // Tracks whether the provided coupon was rejected so we can 400-fast
    // instead of silently creating an order without the promised discount.
    let couponError: string | null = null

    // Validate coupon if provided
    if (couponCode) {
      // Normalize uniformly so "SAVE10", " save10 " and "save10" all match.
      const normalizedCode = couponCode.toUpperCase().trim()
      const coupon = await db.coupon.findUnique({
        where: { code: normalizedCode },
      })

      if (!coupon) {
        couponError = 'كوبون غير صالح - الكوبون غير موجود'
      } else if (!coupon.isActive) {
        couponError = 'هذا الكوبون غير مفعّل'
      } else {
        const now = new Date()
        const started = !coupon.startsAt || now >= new Date(coupon.startsAt)
        const notExpired = !coupon.expiresAt || now <= new Date(coupon.expiresAt)
        const underLimit = !coupon.usageLimit || coupon.usageCount < coupon.usageLimit

        if (!started) {
          couponError = 'هذا الكوبون لم يبدأ بعد'
        } else if (!notExpired) {
          couponError = 'انتهت صلاحية هذا الكوبون'
        } else if (!underLimit) {
          couponError = 'تم تجاوز الحد الأقصى لاستخدام هذا الكوبون'
        } else {
          // Check per-user limit
          let userAllowed = true
          if (coupon.perUserLimit && userId) {
            // Only count non-cancelled orders — a cancelled order already
            // released its stock and refunded loyalty, so it must not also
            // permanently consume the user's quota for this coupon.
            const userUsageCount = await db.order.count({
              where: {
                userId,
                couponId: coupon.id,
                status: { notIn: ['cancelled'] },
              },
            })
            if (userUsageCount >= coupon.perUserLimit) {
              userAllowed = false
              couponError = 'لقد استخدمت هذا الكوبون الحد الأقصى المسموح لك'
            }
          }
          if (userAllowed) {
            let couponDiscount = 0
            if (coupon.type === 'percentage') {
              couponDiscount = (subtotal * Number(coupon.value)) / 100
              if (coupon.maxDiscount && couponDiscount > Number(coupon.maxDiscount)) {
                couponDiscount = Number(coupon.maxDiscount)
              }
            } else {
              // Fixed discount - clamp to subtotal so discount doesn't exceed order value
              couponDiscount = Math.min(Number(coupon.value), subtotal)
            }
            // Check minimum order
            if (!coupon.minOrder || subtotal >= Number(coupon.minOrder)) {
              discount = Math.round(couponDiscount * 100) / 100
              appliedCouponId = coupon.id
              // NOTE: usageCount is incremented inside db.$transaction below
              // with an atomic guarded updateMany (prevents over-issuance and
              // prevents burning the coupon if the order creation fails).
            } else {
              couponError = `الحد الأدنى للطلب ${Number(coupon.minOrder)} د.ل`
            }
          }
        }
      }

      // F2: reject the whole order loudly when the user supplied a coupon that
      // could not be applied — never silently drop a promised discount.
      if (couponError) {
        return NextResponse.json(
          { error: 'Coupon could not be applied', couponError },
          { status: 400 }
        )
      }
    }

    const total = Math.max(0, subtotal + deliveryFee - discount)

    // Generate order number — I-01: the daily sequence can collide under
    // concurrent creations (P2002 on the unique orderNumber). The whole
    // creation transaction is retried with a FRESH number; every failed
    // attempt rolls back completely (coupon claim, reservation) so the
    // retry applies its effects exactly once.

    // ─── Save or find address (ONCE — outside the retry loop) ──────────
    let savedAddressId = addressId || null
    if (!savedAddressId && address && address.streetAddress && address.city) {
      // Create address for this user if not existing
      const newAddr = await db.address.create({
        data: {
          userId,
          label: 'منزل' , // default label
          address: address.streetAddress,
          city: address.city,
          area: address.area || null,
          notes: address.notes || null,
          isDefault: false,
        },
      })
      savedAddressId = newAddr.id
    }

    const runCreateOrderTx = (attemptNumber: string) =>
      db.$transaction(async (tx) => {
      // F1/F6 — Coupon usage is claimed INSIDE the same transaction via the
      // shared CAS machine (claimCouponForOrder). If order creation fails
      // (stock, DB error, mid-transaction throw), the whole transaction
      // rolls back and the coupon is NEVER consumed without a matching
      // order. Two concurrent checkouts fighting for the LAST slot → exactly
      // one wins, the loser rolls back completely with a clean 400.
      if (appliedCouponId) {
        await claimCouponForOrder(tx, appliedCouponId)
      }

      const createdOrder = await tx.order.create({
        data: {
          userId,
          orderNumber: attemptNumber,
          status: 'pending',
          paymentMethod: paymentMethod || 'cod',
          paymentStatus: 'pending',
          subtotal,
          deliveryFee,
          discount,
          total,
          currency: 'LYD',
          notes: notes || null,
          couponId: appliedCouponId,
          addressId: savedAddressId,
          items: {
            create: orderItemsData.map((item) => ({
              productId: item.productId,
              nameAr: item.nameAr,
              nameEn: item.nameEn,
              price: item.price,
              quantity: item.quantity,
              total: item.total,
              image: item.image,
            })),
          },
          statusLog: {
            create: {
              status: 'pending',
              note: 'Order created',
            },
          },
        },
        include: {
          items: true,
          statusLog: {
            orderBy: { createdAt: 'asc' },
          },
        },
      })

      // Reserve stock for each order item — I-01/S1: the AUTHORITATIVE
      // availability guard. A fresh read inside this transaction plus a
      // conditional update (availability must not have changed) closes the
      // oversell window under BOTH SQLite and PostgreSQL. The outer pre-check
      // is only UX; a concurrent winner here produces a clean 400 with a
      // FULL rollback (no partial order, no consumed coupon).
      for (const item of orderItemsData) {
        const freshProduct = await tx.product.findUnique({
          where: { id: item.productId },
          select: { stock: true, reservedStock: true, nameAr: true },
        })
        if (!freshProduct) {
          throw new OrderCreateConflict('INSUFFICIENT_STOCK', `Product not found: ${item.productId}`)
        }
        const availableNow =
          Number(freshProduct.stock) - Number(freshProduct.reservedStock)
        if (availableNow < item.quantity) {
          throw new OrderCreateConflict(
            'INSUFFICIENT_STOCK',
            `Insufficient stock for ${freshProduct.nameAr}. Available: ${availableNow}, Requested: ${item.quantity}`
          )
        }
        const reserved = await tx.product.updateMany({
          where: {
            id: item.productId,
            stock: freshProduct.stock,
            reservedStock: freshProduct.reservedStock,
          },
          data: { reservedStock: { increment: item.quantity } },
        })
        if (reserved.count !== 1) {
          throw new OrderCreateConflict(
            'STOCK_CONCURRENT_CHANGE',
            `Availability for ${freshProduct.nameAr} changed while placing the order — please retry`
          )
        }
        await tx.inventoryMovement.create({
          data: {
            productId: item.productId,
            type: 'reservation',
            quantity: item.quantity,
            reference: createdOrder.orderNumber,
            note: 'Stock reserved for order',
            createdBy: userId,
          },
        })
      }

      return createdOrder
      })

    // I-01 retry loop — each failed attempt rolls back completely, so the
    // successful attempt applies every effect (order, reservation, coupon)
    // exactly once.
    // I-01/F-6: the whole retry loop runs under the in-process creation
    // lock — concurrent checkouts queue briefly (a few ms) instead of
    // starving on SQLite's write-lock busy-retry (see AsyncMutex above).
    let order: Awaited<ReturnType<typeof runCreateOrderTx>> | undefined
    order = await orderCreationMutex.lock(async () => {
      let created: Awaited<ReturnType<typeof runCreateOrderTx>> | undefined
      for (let attempt = 0; attempt < 5 && !created; attempt++) {
        const attemptNumber = await generateOrderNumber()
        try {
          created = await runCreateOrderTx(attemptNumber)
        } catch (err) {
          if (isOrderNumberCollision(err)) continue // fresh number, full retry
          throw err
        }
      }
      return created
    })
    if (!order) {
      throw new OrderCreateConflict(
        'ORDER_NUMBER_COLLISION',
        'تعذر توليد رقم طلب فريد الآن — أعد المحاولة'
      )
    }
    const orderNumber = order.orderNumber

    // ─── Create notification for the user ──────────────────────────────
    try {
      await db.notification.create({
        data: {
          userId,
          titleAr: 'تم استلام طلبك',
          titleEn: 'Order Received',
          bodyAr: `طلبك رقم ${orderNumber} تم استلامه بنجاح وسيتم معالجته قريباً`,
          bodyEn: `Your order #${orderNumber} has been received and will be processed soon`,
          type: 'order',
        },
      })
    } catch {
      // Non-critical - don't fail order creation
    }

    // ─── Send order confirmation email ──────────────────────────────
    try {
      sendEmailToUser(userId, 'order_confirmation', {
        orderNumber,
        items: orderItemsData.map((item) => ({
          name: item.nameAr,
          quantity: item.quantity,
          price: Number(item.price),
        })),
        total,
        estimatedDelivery: '3-5 أيام عمل',
        customerName: user.name || 'عميل',
      }).catch((err) => {
        console.error('[Orders] Order confirmation email failed:', err)
      })
    } catch {
      // Non-critical - don't fail order creation
    }

    // ─── Award loyalty points (1 point per 10 LYD) ───────────────────
    try {
      const pointsEarned = Math.floor(subtotal / 10)
      if (pointsEarned > 0) {
        await db.user.update({
          where: { id: userId },
          data: { loyaltyPoints: { increment: pointsEarned } },
        })
        await db.loyaltyTransaction.create({
          data: {
            userId,
            type: 'earn',
            points: pointsEarned,
            orderId: order.id,
            description: `Points earned for order #${orderNumber}`,
          },
        })
      }
    } catch {
      // Non-critical - don't fail order creation
    }

    // ─── EzonePay: بدء الدفع الإلكتروني بعد إنشاء الطلب ──────────────
    // الطلب يُنشأ أولاً (كما هو) ثم يبدأ الدفع؛ فشل بدء الدفع لا يهدم
    // الطلب — يُعاد مع الاستجابة كي تعرضه الواجهة ويتيح إعادة المحاولة.
    let paymentInit: Awaited<ReturnType<typeof initiateEzonePayOrderPayment>> | null = null
    if ((paymentMethod ?? 'cod') === 'ezonepay') {
      try {
        paymentInit = await initiateEzonePayOrderPayment({
          orderId: order.id,
          orderNumber,
          userId,
          amount: total,
          origin: resolvePublicOrigin(request),
          customerName: user.name,
          customerPhone: user.phone,
        })
        if (paymentInit.ok) {
          try {
            await db.notification.create({
              data: {
                userId,
                titleAr: 'رابط الدفع جاهز',
                titleEn: 'Payment Link Ready',
                bodyAr: `أكمل دفع طلبك رقم ${orderNumber} عبر بوابة Ezone Pay`,
                bodyEn: `Complete payment for order #${orderNumber} via Ezone Pay`,
                type: 'payment',
              },
            })
          } catch {
            // Non-critical - don't fail order creation
          }
        }
      } catch (err) {
        console.error('[Orders] EzonePay initiation failed:', err)
        paymentInit = { ok: false, code: 'EZP-INTERNAL', error: err instanceof Error ? err.message : String(err) }
      }
    }

    // Convert Decimal fields in response
    const transformedOrder = {
      ...order,
      subtotal: Number(order.subtotal),
      deliveryFee: Number(order.deliveryFee),
      discount: Number(order.discount),
      total: Number(order.total),
      items: order.items.map((item) => ({
        ...item,
        price: Number(item.price),
        total: Number(item.total),
      })),
    }

    return NextResponse.json(
      {
        success: true,
        order: transformedOrder,
        ...(paymentInit
          ? {
              payment: paymentInit.ok
                ? {
                    success: true,
                    method: 'ezonepay',
                    transactionId: paymentInit.transactionId,
                    reference: paymentInit.reference,
                    checkoutUrl: paymentInit.checkoutUrl,
                    token: paymentInit.token,
                    mode: paymentInit.mode,
                    gatewayName: paymentInit.gatewayName,
                    amount: total,
                  }
                : {
                    success: false,
                    method: 'ezonepay',
                    code: paymentInit.code,
                    error: paymentInit.error,
                  },
            }
          : {}),
      },
      { status: 201 }
    )
  } catch (error) {
    // A thrown COUPON_CLAIM_FAILED from inside the transaction means the coupon
    // could not be safely claimed for this user right now (limit reached, or it
    // became inactive between validation and checkout). Surface this as a
    // actionable 400 instead of an ambiguous 500 so the client can tell the user.
    if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'COUPON_CLAIM_FAILED') {
      return NextResponse.json(
        { error: 'تعذر تطبيق الكوبون الآن — ربما وصل للحد الأقصى. حاول إعادة الطلب.', couponError: 'COUPON_CLAIM_FAILED' },
        { status: 400 }
      )
    }
    // I-01: hard, actionable creation conflicts (oversell guard, number
    // collision exhaustion) — never surfaced as ambiguous 500s.
    if (error instanceof OrderCreateConflict) {
      const status = error.conflictCode === 'ORDER_NUMBER_COLLISION' ? 409 : 400
      return NextResponse.json(
        { error: error.message, code: error.conflictCode },
        { status }
      )
    }
    if (isDbDeadlock(error)) {
      // F-6/PG: a deadlock victim rolled back completely (no order, no
      // reservation, no burned coupon) — retry the checkout safely.
      return NextResponse.json(
        { error: 'تعارض تزامن أثناء إنشاء الطلب — لم يُطبق شيء. أعد المحاولة.', code: 'DEADLOCK_RETRY' },
        { status: 409 }
      )
    }
    console.error('Error creating order:', error)
    return NextResponse.json(
      { error: 'Failed to create order' },
      { status: 500 }
    )
  }
}
