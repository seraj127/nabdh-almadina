import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { sendEmailToUser } from '@/lib/email'
import { requireAuth } from '@/lib/auth-utils'
import { resolveDeliveryPricing } from '@/lib/delivery-pricing'
import { isOrderNumberUniqueConflict } from '@/lib/order-number'

export const dynamic = "force-dynamic";

// Helper to generate order number: NM-YYYYMMDD-XXXX
async function generateOrderNumber(): Promise<string> {
  const now = new Date()
  const dateStr = now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, '0') +
    String(now.getDate()).padStart(2, '0')

  // Find the count of orders today to generate a sequential number
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)

  const todayOrderCount = await db.order.count({
    where: {
      createdAt: {
        gte: todayStart,
        lt: todayEnd,
      },
    },
  })

  const sequence = String(todayOrderCount + 1).padStart(4, '0')
  return `NM-${dateStr}-${sequence}`
}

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
  deliveryFee?: number
  discount?: number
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

    // Production checkout must not accept an order against a local stock copy
    // while the carrier warehouse reservation API is unavailable.
    if (process.env.NODE_ENV === 'production') {
      return NextResponse.json(
        { error: 'لا يمكن استلام طلب جديد قبل التحقق من المخزون وحجزه لدى شركة الشحن', code: 'CARRIER_RESERVATION_UNAVAILABLE' },
        { status: 503 }
      )
    }

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 })
    }
    const body = rawBody as CreateOrderBody
    const { items: requestedItems, addressId, address, paymentMethod, notes, couponCode } = body

    if (paymentMethod !== undefined && typeof paymentMethod !== 'string') {
      return NextResponse.json({ error: 'Invalid payment method' }, { status: 400 })
    }
    if (couponCode !== undefined && (typeof couponCode !== 'string' || couponCode.length > 40)) {
      return NextResponse.json({ error: 'Invalid coupon code' }, { status: 400 })
    }
    if (addressId !== undefined && (typeof addressId !== 'string' || !addressId.trim())) {
      return NextResponse.json({ error: 'Invalid address ID' }, { status: 400 })
    }
    if (notes !== undefined && (typeof notes !== 'string' || notes.length > 1000)) {
      return NextResponse.json({ error: 'Invalid order notes' }, { status: 400 })
    }

    // Use authenticated userId instead of body userId
    const userId = authUserId;

    // Only cash on delivery is enabled until a real, verified gateway flow
    // is configured. Do not create orders with simulated card/bank payments.
    if (paymentMethod !== undefined && paymentMethod !== 'cod') {
      return NextResponse.json(
        { error: 'طريقة الدفع هذه غير متاحة حالياً', code: 'PAYMENT_METHOD_UNAVAILABLE' },
        { status: 400 }
      )
    }

    if (!requestedItems || !Array.isArray(requestedItems) || requestedItems.length === 0) {
      return NextResponse.json(
        { error: 'Order must contain at least one item' },
        { status: 400 }
      )
    }

    // Validate and consolidate duplicate product lines before checking stock.
    const requestedQuantities = new Map<string, number>()
    for (const item of requestedItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return NextResponse.json(
          { error: 'Each order item must be an object' },
          { status: 400 }
        )
      }
      if (
        typeof item.productId !== 'string'
        || !item.productId.trim()
        || !Number.isSafeInteger(item.quantity)
        || item.quantity < 1
        || item.quantity > 999
      ) {
        return NextResponse.json(
          { error: 'Each item must have a valid productId and an integer quantity from 1 to 999' },
          { status: 400 }
        )
      }

      const combinedQuantity = (requestedQuantities.get(item.productId) || 0) + item.quantity
      if (combinedQuantity > 999) {
        return NextResponse.json(
          { error: 'Combined quantity for a product cannot exceed 999' },
          { status: 400 }
        )
      }
      requestedQuantities.set(item.productId, combinedQuantity)
    }
    const items = Array.from(requestedQuantities, ([productId, quantity]) => ({
      productId,
      quantity,
    }))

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

    const inactiveProducts = products.filter((product) => !product.isActive)
    if (inactiveProducts.length > 0) {
      return NextResponse.json(
        { error: 'One or more products are no longer available', code: 'PRODUCT_INACTIVE' },
        { status: 409 }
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

    // ─── Authoritative delivery pricing ───────────────────────────────
    // A saved address must belong to the authenticated customer. The client
    // fee and mutable DeliveryZone records are never billing authorities.
    let deliveryCity = address?.city || ''
    let deliveryArea = address?.area || null

    if (addressId) {
      const selectedAddress = await db.address.findFirst({
        where: { id: addressId, userId },
        select: { city: true, area: true },
      })
      if (!selectedAddress) {
        return NextResponse.json(
          { error: 'عنوان التوصيل غير موجود أو لا يتبع حسابك' },
          { status: 404 }
        )
      }
      deliveryCity = selectedAddress.city
      deliveryArea = selectedAddress.area
    } else if (!address?.streetAddress || !address.city) {
      return NextResponse.json(
        { error: 'عنوان التوصيل والمدينة مطلوبان' },
        { status: 400 }
      )
    }

    const deliveryPricing = resolveDeliveryPricing(deliveryCity, deliveryArea)
    if (!deliveryPricing.ok) {
      return NextResponse.json(
        {
          error: deliveryPricing.code === 'CITY_NOT_SERVED'
            ? 'التوصيل غير متاح لهذه المدينة حالياً'
            : 'منطقة التوصيل غير معتمدة حالياً',
          code: deliveryPricing.code,
        },
        { status: 400 }
      )
    }
    const deliveryFee = deliveryPricing.fee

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

    // Generate order number
    let orderNumber = ''

    // Save the new address inside the order transaction to avoid orphan
    // addresses when order creation, coupon claiming, or stock reservation fails.
    let savedAddressId = addressId || null

    // Create order with items and initial status log, reserving stock atomically
    let order: any = null
    for (let attempt = 0; attempt < 3; attempt++) {
      orderNumber = await generateOrderNumber()
      // A failed unique-number claim rolls the entire transaction back. Reset
      // the address ID before retrying because an address created in the
      // rolled-back attempt no longer exists.
      savedAddressId = addressId || null
      try {
        order = await db.$transaction(async (tx) => {
      // F1 — Coupon usage is claimed inside the same transaction as order
      // creation. If order creation fails (stock, DB error), the whole
      // transaction rolls back and the coupon is NEVER consumed without a
      // matching order.
      if (appliedCouponId) {
        // Revalidate the coupon in the transaction, then claim its exact
        // usageCount snapshot. The compare-and-set serializes competing
        // checkouts against this coupon row and prevents limit over-issuance.
        const fresh = await tx.coupon.findUnique({ where: { id: appliedCouponId } })
        const now = new Date()
        const stillValid = fresh
          && fresh.isActive
          && (!fresh.startsAt || now >= fresh.startsAt)
          && (!fresh.expiresAt || now <= fresh.expiresAt)
          && (!fresh.usageLimit || fresh.usageCount < fresh.usageLimit)
        if (!stillValid) {
          throw new Error('COUPON_CLAIM_FAILED')
        }

        const claim = await tx.coupon.updateMany({
          where: {
            id: appliedCouponId,
            isActive: true,
            usageCount: fresh.usageCount,
          },
          data: { usageCount: { increment: 1 } },
        })
        if (claim.count !== 1) {
          throw new Error('COUPON_CLAIM_FAILED')
        }

        // Recheck the per-user limit after acquiring the coupon-row claim.
        // This closes the window where an earlier request's precheck ran
        // before another order committed.
        if (fresh.perUserLimit > 0) {
          const userUsageCount = await tx.order.count({
            where: {
              userId,
              couponId: appliedCouponId,
              status: { notIn: ['cancelled'] },
            },
          })
          if (userUsageCount >= fresh.perUserLimit) {
            throw new Error('COUPON_USER_LIMIT')
          }
        }
      }

      if (!savedAddressId && address && address.streetAddress && address.city) {
        const newAddr = await tx.address.create({
          data: {
            userId,
            label: 'منزل',
            address: address.streetAddress,
            city: address.city,
            area: address.area || null,
            notes: address.notes || null,
            isDefault: false,
          },
        })
        savedAddressId = newAddr.id
      }

      const createdOrder = await tx.order.create({
        data: {
          userId,
          orderNumber,
          status: 'pending',
          paymentMethod: 'cod',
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

      // Reserve stock with compare-and-set against the snapshot used for
      // availability validation. A concurrent reservation or stock edit makes
      // the conditional update fail and rolls back the order transaction.
      for (const item of orderItemsData) {
        const productSnapshot = productMap.get(item.productId)!
        const reservation = await tx.product.updateMany({
          where: {
            id: item.productId,
            isActive: true,
            stock: productSnapshot.stock,
            reservedStock: productSnapshot.reservedStock,
          },
          data: { reservedStock: { increment: item.quantity } },
        })

        if (reservation.count !== 1) {
          throw new Error('ORDER_STOCK_CLAIM_FAILED')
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
        break
      } catch (error) {
        if (!isOrderNumberUniqueConflict(error) || attempt === 2) throw error
      }
    }
    if (!order) throw new Error('ORDER_CREATION_FAILED')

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
        subtotal,
        deliveryFee,
        discount,
        total,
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
      { success: true, order: transformedOrder },
      { status: 201 }
    )
  } catch (error) {
    // A thrown COUPON_CLAIM_FAILED from inside the transaction means the coupon
    // could not be safely claimed for this user right now (limit reached, or it
    // became inactive between validation and checkout). Surface this as a
    // actionable 400 instead of an ambiguous 500 so the client can tell the user.
    if (error instanceof Error && error.message === 'COUPON_CLAIM_FAILED') {
      return NextResponse.json(
        { error: 'تعذر تطبيق الكوبون الآن — ربما وصل للحد الأقصى. حاول إعادة الطلب.', couponError: 'COUPON_CLAIM_FAILED' },
        { status: 400 }
      )
    }
    if (error instanceof Error && error.message === 'ORDER_STOCK_CLAIM_FAILED') {
      return NextResponse.json(
        { error: 'تغير المخزون أثناء إنشاء الطلب. حدّث السلة وحاول مرة أخرى.', code: 'ORDER_STOCK_CLAIM_FAILED' },
        { status: 409 }
      )
    }
    if (error instanceof Error && error.message === 'COUPON_USER_LIMIT') {
      return NextResponse.json(
        { error: 'لقد استخدمت هذا الكوبون الحد الأقصى المسموح لك', couponError: 'COUPON_USER_LIMIT' },
        { status: 400 }
      )
    }
    console.error('Error creating order:', error)
    return NextResponse.json(
      { error: 'Failed to create order' },
      { status: 500 }
    )
  }
}
