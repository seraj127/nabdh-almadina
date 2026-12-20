import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin } from '@/lib/auth-utils';

export const dynamic = "force-dynamic";

// ─── GET: List shipments with filters ───────────────────────────
export async function GET(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || '';
    const carrierId = searchParams.get('carrierId') || '';
    const search = searchParams.get('search') || '';
    const limit = parseInt(searchParams.get('limit') || '20', 10);
    const offset = parseInt(searchParams.get('offset') || '0', 10);

    const where: Record<string, unknown> = {};
    if (status) where.status = status;
    if (carrierId) where.carrierId = carrierId;
    if (search) {
      where.OR = [
        { trackingNumber: { contains: search } },
        { waybillNumber: { contains: search } },
        { order: { orderNumber: { contains: search } } },
      ];
    }

    const [shipments, total] = await Promise.all([
      db.shipment.findMany({
        where,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              status: true,
              total: true,
              paymentMethod: true,
              user: { select: { id: true, name: true, phone: true } },
              address: true,
            },
          },
          carrier: {
            select: {
              id: true,
              nameAr: true,
              nameEn: true,
              code: true,
              type: true,
              trackingUrl: true,
            },
          },
          logs: {
            orderBy: { occurredAt: 'desc' },
            take: 5,
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.shipment.count({ where }),
    ]);

    return NextResponse.json({
      shipments: serializeDecimal(shipments),
      total,
    });
  } catch (error) {
    console.error('[SHIPMENTS_GET]', error);
    return NextResponse.json({ error: 'Failed to fetch shipments' }, { status: 500 });
  }
}

// ─── POST: Create a shipment for an order ───────────────────────
export async function POST(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const {
      orderId, carrierId, trackingNumber, waybillNumber,
      weight, shippingCost, notes,
    } = body;

    if (!orderId || !carrierId) {
      return NextResponse.json(
        { error: 'Order ID and Carrier ID are required' },
        { status: 400 }
      );
    }

    // Check order exists
    const order = await db.order.findUnique({
      where: { id: orderId },
      include: { address: true },
    });

    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    if (!['confirmed', 'processing'].includes(order.status) || order.paymentStatus === 'refunded') {
      return NextResponse.json(
        { error: 'Only confirmed or processing, non-refunded orders can be shipped' },
        { status: 409 }
      );
    }

    // Check if shipment already exists for this order
    const existingShipment = await db.shipment.findUnique({
      where: { orderId },
    });

    if (existingShipment) {
      return NextResponse.json(
        { error: 'Shipment already exists for this order' },
        { status: 409 }
      );
    }

    // Check carrier exists
    const carrier = await db.shippingCarrier.findUnique({
      where: { id: carrierId },
    });

    if (!carrier) {
      return NextResponse.json({ error: 'Carrier not found' }, { status: 404 });
    }
    if (!carrier.isActive) {
      return NextResponse.json({ error: 'Carrier is inactive' }, { status: 409 });
    }

    // Calculate shipping cost if not provided. COD is derived from the
    // server-side order total; client-supplied codAmount is ignored.
    const calculatedCost = shippingCost ?? Number(carrier.basePrice);
    if (!Number.isFinite(Number(calculatedCost)) || Number(calculatedCost) < 0) {
      return NextResponse.json({ error: 'Invalid shipping cost' }, { status: 400 });
    }
    const codAmt = order.paymentMethod === 'cod' && order.paymentStatus !== 'paid'
      ? Number(order.total)
      : 0;

    // Pickup scheduling is internal; no delivery-date promise is stored.

    // Create shipment + update order status + notifications in transaction
    const result = await db.$transaction(async (tx) => {
      // Create shipment
      const shipment = await tx.shipment.create({
        data: {
          orderId,
          carrierId,
          trackingNumber: trackingNumber || null,
          waybillNumber: waybillNumber || null,
          weight: weight || null,
          shippingCost: calculatedCost,
          codAmount: codAmt,
          notes: notes || null,
        },
      });

      // Create initial shipment log
      await tx.shipmentLog.create({
        data: {
          shipmentId: shipment.id,
          status: 'created',
          location: 'مستودع نبض المدينة',
          descriptionAr: 'تم إنشاء الشحنة وتجهيزها للتسليم لشركة الشحن',
          descriptionEn: 'Shipment created and prepared for carrier pickup',
        },
      });

      // Compare-and-set the order state so shipment creation cannot race
      // with cancellation, refund, or another status transition.
      const orderClaim = await tx.order.updateMany({
        where: { id: orderId, status: order.status, paymentStatus: { not: 'refunded' } },
        data: { status: 'shipped' },
      });
      if (orderClaim.count !== 1) {
        throw new Error('SHIPMENT_ORDER_STATE_CONFLICT');
      }

      await tx.orderStatusLog.create({
        data: {
          orderId,
          status: 'shipped',
          note: `Shipment created with ${carrier.nameAr} - Tracking: ${trackingNumber || 'N/A'}`,
        },
      });

      // Update carrier shipment count
      await tx.shippingCarrier.update({
        where: { id: carrierId },
        data: { totalShipments: { increment: 1 } },
      });

      // Send notification to customer
      await tx.notification.create({
        data: {
          userId: order.userId,
          titleAr: 'تم شحن طلبك',
          titleEn: 'Order Shipped',
          bodyAr: `طلبك رقم ${order.orderNumber} تم شحنه عبر ${carrier.nameAr}${trackingNumber ? ` - رقم التتبع: ${trackingNumber}` : ''}`,
          bodyEn: `Your order #${order.orderNumber} has been shipped via ${carrier.nameEn}${trackingNumber ? ` - Tracking: ${trackingNumber}` : ''}`,
          type: 'order',
        },
      });

      return shipment;
    });

    // Try to push to carrier API if integrated
    if (carrier.isIntegrated && carrier.apiEndpoint) {
      try {
        await pushShipmentToCarrier(carrier, {
          id: result.id,
          trackingNumber: result.trackingNumber,
          weight: result.weight ? Number(result.weight) : null,
          shippingCost: Number(result.shippingCost),
          codAmount: Number(result.codAmount),
        }, { orderNumber: order.orderNumber, total: Number(order.total), notes: order.notes });
      } catch (apiError) {
        console.error('[CARRIER_API_PUSH_FAILED]', apiError);
        // Non-critical - shipment is still created locally
      }
    }

    const shipmentWithDetails = await db.shipment.findUnique({
      where: { id: result.id },
      include: {
        order: { select: { orderNumber: true, status: true } },
        carrier: { select: { nameAr: true, nameEn: true, code: true } },
        logs: { orderBy: { occurredAt: 'desc' } },
      },
    });

    return NextResponse.json(serializeDecimal(shipmentWithDetails), { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message === 'SHIPMENT_ORDER_STATE_CONFLICT') {
      return NextResponse.json({ error: 'Order state changed before shipment creation', code: 'SHIPMENT_ORDER_STATE_CONFLICT' }, { status: 409 });
    }
    console.error('[SHIPMENTS_POST]', error);
    return NextResponse.json({ error: 'Failed to create shipment' }, { status: 500 });
  }
}

// ─── PATCH: Update shipment status ──────────────────────────────
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const {
      id, status, trackingNumber, waybillNumber, weight, shippingCost, notes,
      location, descriptionAr, descriptionEn, codCollected, codCollectionReference,
    } = body;

    if (typeof id !== 'string' || !id) {
      return NextResponse.json({ error: 'Shipment ID is required' }, { status: 400 });
    }

    const shipment = await db.shipment.findUnique({
      where: { id },
      include: { order: { include: { items: true } }, carrier: true },
    });
    if (!shipment) {
      return NextResponse.json({ error: 'Shipment not found' }, { status: 404 });
    }

    const transitions: Record<string, string[]> = {
      created: ['picked_up', 'failed'],
      picked_up: ['in_transit', 'failed'],
      in_transit: ['out_for_delivery', 'failed'],
      out_for_delivery: ['delivered', 'failed'],
      failed: ['out_for_delivery', 'returned'],
      delivered: [],
      returned: [],
    };
    const knownStatuses = Object.keys(transitions);
    if (status !== undefined && (typeof status !== 'string' || !knownStatuses.includes(status))) {
      return NextResponse.json({ error: 'Invalid shipment status' }, { status: 400 });
    }

    const effectiveStatus = status ?? shipment.status;
    const statusChanged = status !== undefined && status !== shipment.status;
    if (statusChanged && !transitions[shipment.status]?.includes(status)) {
      return NextResponse.json(
        { error: `Shipment cannot transition from ${shipment.status} to ${status}`, code: 'SHIPMENT_TRANSITION_INVALID' },
        { status: 409 },
      );
    }

    if (codCollected !== undefined && typeof codCollected !== 'boolean') {
      return NextResponse.json({ error: 'codCollected must be a boolean' }, { status: 400 });
    }
    if (codCollected === false && shipment.codCollected) {
      return NextResponse.json({ error: 'COD collection cannot be reversed through this endpoint' }, { status: 409 });
    }
    if (codCollected === true) {
      if (shipment.codCollected) {
        return NextResponse.json({ error: 'COD has already been recorded as collected' }, { status: 409 });
      }
      if (effectiveStatus !== 'delivered' || Number(shipment.codAmount) <= 0) {
        return NextResponse.json({ error: 'COD can only be collected for a delivered shipment with a positive COD amount' }, { status: 400 });
      }
      if (typeof codCollectionReference !== 'string' || !codCollectionReference.trim() || codCollectionReference.trim().length > 100) {
        return NextResponse.json({ error: 'A valid COD collection receipt/reference is required' }, { status: 400 });
      }
    }

    const updateData: any = {};
    if (trackingNumber !== undefined) updateData.trackingNumber = trackingNumber;
    if (waybillNumber !== undefined) updateData.waybillNumber = waybillNumber;
    if (weight !== undefined) {
      if (weight !== null && (!Number.isFinite(Number(weight)) || Number(weight) < 0)) {
        return NextResponse.json({ error: 'Invalid shipment weight' }, { status: 400 });
      }
      updateData.weight = weight;
    }
    if (shippingCost !== undefined) {
      if (!Number.isFinite(Number(shippingCost)) || Number(shippingCost) < 0) {
        return NextResponse.json({ error: 'Invalid shipping cost' }, { status: 400 });
      }
      updateData.shippingCost = shippingCost;
    }
    if (notes !== undefined) updateData.notes = notes;
    if (statusChanged) {
      updateData.status = status;
      updateData.lastSyncedAt = new Date();
      if (status === 'picked_up') updateData.actualPickup = new Date();
      if (status === 'delivered') updateData.actualDelivery = new Date();
      if (status === 'failed') updateData.failedAttempts = { increment: 1 };
    }
    if (codCollected === true) updateData.codCollected = true;

    const orderStatusMap: Record<string, string> = {
      picked_up: 'shipped',
      in_transit: 'shipped',
      out_for_delivery: 'shipped',
      delivered: 'delivered',
      failed: 'shipped',
      returned: 'returned',
    };
    const newOrderStatus = orderStatusMap[effectiveStatus];

    const updatedShipment = await db.$transaction(async (tx) => {
      // Claim both shipment status and COD flag before creating logs or
      // changing the order. Competing callbacks cannot duplicate effects.
      const shipmentClaim = await tx.shipment.updateMany({
        where: { id, status: shipment.status, codCollected: shipment.codCollected },
        data: updateData,
      });
      if (shipmentClaim.count !== 1) throw new Error('SHIPMENT_STATE_CONFLICT');

      if (statusChanged || codCollected === true) {
        await tx.shipmentLog.create({
          data: {
            shipmentId: id,
            status: effectiveStatus,
            location: location || null,
            descriptionAr: descriptionAr || (codCollected === true
              ? `تم تسليم الشحنة — إثبات التحصيل: ${codCollectionReference.trim()}`
              : getStatusDescriptionAr(effectiveStatus)),
            descriptionEn: descriptionEn || (codCollected === true
              ? `Shipment delivered — COD receipt: ${codCollectionReference.trim()}`
              : getStatusDescriptionEn(effectiveStatus)),
          },
        });
      }

      const orderUpdateData: any = {};
      if (newOrderStatus && newOrderStatus !== shipment.order.status) {
        orderUpdateData.status = newOrderStatus;
        if (newOrderStatus === 'delivered') orderUpdateData.deliveredAt = new Date();
      }
      if (codCollected === true) orderUpdateData.paymentStatus = 'paid';

      if (Object.keys(orderUpdateData).length > 0) {
        const orderClaim = await tx.order.updateMany({
          where: {
            id: shipment.orderId,
            status: shipment.order.status,
            paymentStatus: { not: 'refunded' },
          },
          data: orderUpdateData,
        });
        if (orderClaim.count !== 1) throw new Error('SHIPMENT_ORDER_STATE_CONFLICT');

        // Physical delivery consumes the reserved stock exactly once. The
        // shipment/order state claims and stock movement share this transaction.
        if (newOrderStatus === 'delivered' && shipment.order.status !== 'delivered') {
          for (const item of shipment.order.items) {
            const deducted = await tx.product.updateMany({
              where: {
                id: item.productId,
                stock: { gte: item.quantity },
                reservedStock: { gte: item.quantity },
              },
              data: {
                stock: { decrement: item.quantity },
                reservedStock: { decrement: item.quantity },
              },
            });
            if (deducted.count !== 1) {
              throw new Error('ORDER_DELIVERY_STOCK_INCONSISTENT');
            }
            await tx.inventoryMovement.create({
              data: {
                productId: item.productId,
                type: 'out',
                quantity: item.quantity,
                reference: shipment.order.orderNumber,
                note: 'Stock deducted on shipment delivery',
              },
            });
          }
        }

        if (newOrderStatus && newOrderStatus !== shipment.order.status) {
          await tx.orderStatusLog.create({
            data: {
              orderId: shipment.orderId,
              status: newOrderStatus,
              note: `Shipment status: ${effectiveStatus} via ${shipment.carrier.nameAr}`,
            },
          });
        }
      }

      return tx.shipment.findUnique({
        where: { id },
        include: {
          order: { select: { orderNumber: true, status: true, paymentStatus: true } },
          carrier: { select: { nameAr: true, nameEn: true, code: true } },
          logs: { orderBy: { occurredAt: 'desc' } },
        },
      });
    });

    // Notifications are non-critical and occur only after the state change commits.
    if (statusChanged) {
      const messages: Record<string, { titleAr: string; titleEn: string; bodyAr: string; bodyEn: string }> = {
        out_for_delivery: {
          titleAr: 'شحنتك في الطريق إليك',
          titleEn: 'Your Shipment is Out for Delivery',
          bodyAr: `شحنة طلبك رقم ${shipment.order.orderNumber} خرجت للتوصيل`,
          bodyEn: `Your shipment for order #${shipment.order.orderNumber} is out for delivery`,
        },
        delivered: {
          titleAr: 'تم تسليم شحنتك',
          titleEn: 'Shipment Delivered',
          bodyAr: `تم تسليم شحنة طلبك رقم ${shipment.order.orderNumber} بنجاح`,
          bodyEn: `Your shipment for order #${shipment.order.orderNumber} has been delivered`,
        },
        failed: {
          titleAr: 'فشل تسليم الشحنة',
          titleEn: 'Delivery Failed',
          bodyAr: `فشل تسليم شحنة طلبك رقم ${shipment.order.orderNumber}. سيتم إعادة المحاولة`,
          bodyEn: `Delivery failed for order #${shipment.order.orderNumber}. Will retry`,
        },
      };
      const message = messages[effectiveStatus];
      if (message) {
        try {
          await db.notification.create({
            data: { userId: shipment.order.userId, ...message, type: 'order' },
          });
        } catch {
          // Notification failure must not undo a committed shipment transition.
        }
      }
    }

    return NextResponse.json(serializeDecimal(updatedShipment));
  } catch (error) {
    if (error instanceof Error && ['SHIPMENT_STATE_CONFLICT', 'SHIPMENT_ORDER_STATE_CONFLICT', 'ORDER_DELIVERY_STOCK_INCONSISTENT'].includes(error.message)) {
      return NextResponse.json({ error: 'تغيرت حالة الشحنة أو الطلب، أو ظهر عدم اتساق بالمخزون؛ أعد تحميل البيانات.', code: error.message }, { status: 409 });
    }
    console.error('[SHIPMENTS_PATCH]', error);
    return NextResponse.json({ error: 'Failed to update shipment' }, { status: 500 });
  }
}

// ─── Helper: Push shipment to carrier API ───────────────────────
async function pushShipmentToCarrier(
  carrier: { apiEndpoint: string | null; apiKey: string | null; apiSecret: string | null },
  shipment: { id: string; trackingNumber: string | null; weight: number | null; shippingCost: number; codAmount: number },
  order: { orderNumber: string; total: number; notes: string | null }
) {
  if (!carrier.apiEndpoint) return;

  const response = await fetch(carrier.apiEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(carrier.apiKey ? { 'Authorization': `Bearer ${carrier.apiKey}` } : {}),
      ...(carrier.apiSecret ? { 'X-API-Secret': carrier.apiSecret } : {}),
    },
    body: JSON.stringify({
      shipmentId: shipment.id,
      trackingNumber: shipment.trackingNumber,
      orderNumber: order.orderNumber,
      weight: shipment.weight,
      codAmount: shipment.codAmount,
      notes: order.notes,
    }),
  });

  if (!response.ok) {
    throw new Error(`Carrier API returned ${response.status}`);
  }

  const data = await response.json();

  // Update shipment with carrier response
  await db.shipment.update({
    where: { id: shipment.id },
    data: {
      carrierData: JSON.stringify(data),
      lastSyncedAt: new Date(),
      ...(data.trackingNumber ? { trackingNumber: data.trackingNumber } : {}),
      ...(data.waybillNumber ? { waybillNumber: data.waybillNumber } : {}),
    },
  });
}

// ─── Helper: Status descriptions ────────────────────────────────
function getStatusDescriptionAr(status: string): string {
  const map: Record<string, string> = {
    created: 'تم إنشاء الشحنة',
    picked_up: 'تم استلام الشحنة من المستودع',
    in_transit: 'الشحنة في الطريق',
    out_for_delivery: 'الشحنة خرجت للتوصيل',
    delivered: 'تم تسليم الشحنة',
    failed: 'فشل تسليم الشحنة',
    returned: 'تم إرجاع الشحنة',
  };
  return map[status] || status;
}

function getStatusDescriptionEn(status: string): string {
  const map: Record<string, string> = {
    created: 'Shipment created',
    picked_up: 'Shipment picked up from warehouse',
    in_transit: 'Shipment in transit',
    out_for_delivery: 'Shipment out for delivery',
    delivered: 'Shipment delivered',
    failed: 'Delivery attempt failed',
    returned: 'Shipment returned',
  };
  return map[status] || status;
}
