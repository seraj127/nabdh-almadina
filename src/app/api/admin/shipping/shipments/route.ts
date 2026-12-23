import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { serializeDecimal } from '@/lib/serialize';
import { requireAdmin, getSessionUser } from '@/lib/auth-utils';
import {
  OrderSideEffectError,
  releaseOrderStock,
  releaseCouponForOrder,
  reverseLoyaltyForOrder,
  deductStockOnDelivery,
  type OrderForSideEffects,
} from '@/lib/order-side-effects';
import { refundOrderOnCancellation } from '@/lib/refunds';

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
      weight, shippingCost, codAmount, notes,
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

    // Calculate shipping cost if not provided
    const calculatedCost = shippingCost ?? Number(carrier.basePrice);
    const codAmt = codAmount ?? (order.paymentMethod === 'cod' ? Number(order.total) : 0);

    // Calculate estimated delivery
    const estimatedDelivery = new Date();
    estimatedDelivery.setDate(estimatedDelivery.getDate() + Number(carrier.estimatedDays));

    const estimatedPickup = new Date();
    estimatedPickup.setDate(estimatedPickup.getDate() + 1);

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
          estimatedPickup,
          estimatedDelivery,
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

      // Update order status to shipped
      await tx.order.update({
        where: { id: orderId },
        data: { status: 'shipped' },
      });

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
    console.error('[SHIPMENTS_POST]', error);
    return NextResponse.json({ error: 'Failed to create shipment' }, { status: 500 });
  }
}


// ─── PATCH: Update shipment (status transitions + fields) ──────────
//
// F-7/F-9 rework (unification round): this admin shipment-status path was
// the LAST order-status writer without guards — unconditional updates with
// NO transaction: delivered never deducted stock (bookkeeping-free goods),
// returned→cancelled released nothing and refunded nothing, and COD
// collection was INFERRED from codAmount > 0.
// It now runs the SAME guarded machines as the carrier webhook:
//   - ONE transaction + CAS claims on the shipment row and the order row
//     (exactly one concurrent transition wins, loser gets 409).
//   - delivered → atomic stock deduction (deductStockOnDelivery).
//   - returned → the full guarded cancel chain (stock/coupon/loyalty) +
//     the unified cancellation-refund machine (formal Refund row + wallet
//     movement + roll-up + audit).
//   - COD: collection is recorded ONLY on explicit evidence
//     (body.codCollected === true) — a delivery without evidence keeps the
//     order paymentStatus 'pending' and REC-10 flags it until resolved.
export async function PATCH(request: NextRequest) {
  const authError = await requireAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const {
      id, status, trackingNumber, waybillNumber, weight, shippingCost,
      notes, location, descriptionAr, descriptionEn, codCollected,
    } = body;

    if (!id) {
      return NextResponse.json({ error: 'Shipment ID is required' }, { status: 400 });
    }

    const shipment = await db.shipment.findUnique({
      where: { id },
      include: { order: true, carrier: true },
    });

    if (!shipment) {
      return NextResponse.json({ error: 'Shipment not found' }, { status: 404 });
    }

    // Plain (non-status) field updates.
    const updateData: Record<string, unknown> = {};
    if (trackingNumber !== undefined) updateData.trackingNumber = trackingNumber;
    if (waybillNumber !== undefined) updateData.waybillNumber = waybillNumber;
    if (weight !== undefined) updateData.weight = weight;
    if (shippingCost !== undefined) updateData.shippingCost = shippingCost;
    if (notes !== undefined) updateData.notes = notes;

    // ── Status transition: the guarded path (F-7/F-9) ──
    if (status && status !== shipment.status) {
      const validShipmentStatuses = ['created', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'failed', 'returned'];
      if (!validShipmentStatuses.includes(status)) {
        return NextResponse.json(
          { error: `Invalid status. Must be one of: ${validShipmentStatuses.join(', ')}` },
          { status: 400 }
        );
      }

      const sessionUser = await getSessionUser(request);
      const actorId = sessionUser?.userId ?? null;
      const codCollectedExplicit = codCollected === true;

      await db.$transaction(async (tx) => {
        // Shipment log INSIDE the same transaction as the transition.
        await tx.shipmentLog.create({
          data: {
            shipmentId: id,
            status,
            location: location || null,
            descriptionAr: descriptionAr || getStatusDescriptionAr(status),
            descriptionEn: descriptionEn || getStatusDescriptionEn(status),
          },
        });

        // CAS claim on the shipment row — exactly one concurrent transition wins.
        const shipUpdate: Record<string, unknown> = { status, lastSyncedAt: new Date(), ...updateData };
        if (status === 'picked_up') shipUpdate.actualPickup = new Date();
        if (status === 'delivered') {
          shipUpdate.actualDelivery = new Date();
          if (codCollectedExplicit) shipUpdate.codCollected = true; // F-9: explicit evidence ONLY
        }
        if (status === 'failed') shipUpdate.failedAttempts = { increment: 1 };

        const shipClaim = await tx.shipment.updateMany({
          where: { id, status: shipment.status },
          data: shipUpdate,
        });
        if (shipClaim.count !== 1) {
          throw new OrderSideEffectError(
            'SHIPMENT_STATE_CONFLICT',
            'Shipment status changed concurrently — reload and retry'
          );
        }

        // The order-side machines need the live item list.
        const items = await tx.orderItem.findMany({
          where: { orderId: shipment.orderId },
          select: { productId: true, quantity: true },
        });
        const ctx: OrderForSideEffects = {
          id: shipment.order.id,
          userId: shipment.order.userId,
          orderNumber: shipment.order.orderNumber,
          couponId: shipment.order.couponId,
          currency: shipment.order.currency,
          items,
        };

        const orderStatusMap: Record<string, string> = {
          picked_up: 'shipped',
          in_transit: 'shipped',
          out_for_delivery: 'shipped',
          delivered: 'delivered',
          failed: 'shipped',
        };

        if (status === 'returned') {
          // I-05/F-7: goods came back. UNDELIVERED order → the full guarded
          // cancel chain + the unified cancellation-refund machine. AFTER
          // delivery → RETURN_AWAITING_INSPECTION (never auto-restock).
          if (['pending', 'confirmed', 'processing', 'shipped'].includes(shipment.order.status)) {
            const claimed = await tx.order.updateMany({
              where: { id: shipment.orderId, status: shipment.order.status },
              data: { status: 'cancelled', cancelledAt: new Date() },
            });
            if (claimed.count !== 1) {
              throw new OrderSideEffectError(
                'ORDER_STATE_CONFLICT',
                'Order status changed concurrently — reload and retry'
              );
            }
            await releaseOrderStock(tx, ctx, 'Stock released due to shipment return (admin)');
            await releaseCouponForOrder(tx, ctx);
            await reverseLoyaltyForOrder(
              tx,
              ctx,
              `Points reversed due to shipment return of order #${shipment.order.orderNumber}`
            );
            // F-3/F-8: the SAME unified cancellation-refund machine — wallet
            // CAS + wallet ledger + FORMAL Refund row + roll-up + audit.
            await refundOrderOnCancellation(tx, {
              order: {
                id: ctx.id,
                userId: ctx.userId,
                orderNumber: ctx.orderNumber,
                currency: ctx.currency,
              },
              reason: 'Shipment returned (admin) — wallet payment refunded',
              actorId,
            });
            await tx.orderStatusLog.create({
              data: {
                orderId: shipment.orderId,
                status: 'cancelled',
                note: `Shipment returned via ${shipment.carrier.nameAr} — order cancelled, stock released, wallet refunded`,
              },
            });
            await tx.notification.create({
              data: {
                userId: shipment.order.userId,
                titleAr: 'تم إرجاع الشحنة',
                titleEn: 'Shipment Returned',
                bodyAr: `تم إرجاع شحنة طلبك رقم ${shipment.order.orderNumber}`,
                bodyEn: `Your shipment for order #${shipment.order.orderNumber} has been returned`,
                type: 'order',
              },
            });
          } else if (shipment.order.status === 'delivered') {
            await tx.auditLog.create({
              data: {
                userId: actorId,
                action: 'RETURN_AWAITING_INSPECTION',
                entity: 'Shipment',
                entityId: id,
                details: `Shipment ${shipment.trackingNumber} (order ${shipment.order.orderNumber}) returned AFTER delivery — goods awaiting inspection; no automatic restock. Decide via admin inventory (return/return_writeoff).`,
              },
            });
          }
          // Other order states: financial effects were already applied by
          // their own guarded paths — nothing more to do here.
        } else {
          const newOrderStatus = orderStatusMap[status];
          if (newOrderStatus && newOrderStatus !== shipment.order.status) {
            // F-9: COD becomes paid ONLY on explicit admin evidence.
            const codConfirmable =
              status === 'delivered' &&
              codCollectedExplicit &&
              shipment.order.paymentMethod === 'cod' &&
              !['paid', 'refunded', 'partially_refunded'].includes(shipment.order.paymentStatus);

            const claimed = await tx.order.updateMany({
              where: { id: shipment.orderId, status: shipment.order.status },
              data: {
                status: newOrderStatus,
                ...(newOrderStatus === 'delivered' ? { deliveredAt: new Date() } : {}),
                ...(codConfirmable ? { paymentStatus: 'paid' } : {}),
              },
            });
            if (claimed.count !== 1) {
              throw new OrderSideEffectError(
                'ORDER_STATE_CONFLICT',
                'Order status changed concurrently — reload and retry'
              );
            }

            // I-03/S9: delivery deducts stock+reservation through the SAME
            // guarded machine — no free goods via the admin path either.
            if (status === 'delivered') {
              try {
                await deductStockOnDelivery(tx, ctx, actorId);
              } catch (stockErr) {
                if (
                  stockErr instanceof OrderSideEffectError &&
                  stockErr.code === 'STOCK_DEDUCT_FAILED'
                ) {
                  await tx.auditLog.create({
                    data: {
                      userId: actorId,
                      action: 'DELIVERY_STOCK_INCONSISTENT',
                      entity: 'Shipment',
                      entityId: id,
                      details: `Delivery recorded for order ${shipment.order.orderNumber} but the stock/reservation CAS failed (${stockErr.message}). Stock was NOT deducted — manual inventory correction required.`,
                    },
                  });
                } else {
                  throw stockErr;
                }
              }
            }

            if (codConfirmable) {
              await tx.auditLog.create({
                data: {
                  userId: actorId,
                  action: 'COD_COLLECTION_CONFIRMED',
                  entity: 'Shipment',
                  entityId: id,
                  details: JSON.stringify({
                    orderId: shipment.orderId,
                    orderNumber: shipment.order.orderNumber,
                    evidence: 'admin-explicit-confirmation',
                    paymentStatusAfter: 'paid',
                    actor: actorId,
                  }),
                },
              });
            }

            await tx.orderStatusLog.create({
              data: {
                orderId: shipment.orderId,
                status: newOrderStatus,
                note: `Shipment status: ${status} via ${shipment.carrier.nameAr}`,
              },
            });

            const msg: { titleAr: string; titleEn: string; bodyAr: string; bodyEn: string } | undefined =
              status === 'out_for_delivery'
                ? {
                    titleAr: 'شحنتك في الطريق إليك',
                    titleEn: 'Your Shipment is Out for Delivery!',
                    bodyAr: `شحنة طلبك رقم ${shipment.order.orderNumber} خرجت للتوصيل`,
                    bodyEn: `Your shipment for order #${shipment.order.orderNumber} is out for delivery`,
                  }
                : status === 'delivered'
                  ? {
                      titleAr: 'تم تسليم شحنتك',
                      titleEn: 'Shipment Delivered',
                      bodyAr: `تم تسليم شحنة طلبك رقم ${shipment.order.orderNumber} بنجاح`,
                      bodyEn: `Your shipment for order #${shipment.order.orderNumber} has been delivered`,
                    }
                  : status === 'failed'
                    ? {
                        titleAr: 'فشل تسليم الشحنة',
                        titleEn: 'Delivery Failed',
                        bodyAr: `فشل تسليم شحنة طلبك رقم ${shipment.order.orderNumber}. سيتم إعادة المحاولة`,
                        bodyEn: `Delivery attempt failed for order #${shipment.order.orderNumber}. Will retry`,
                      }
                    : undefined;
            if (msg) {
              await tx.notification.create({
                data: {
                  userId: shipment.order.userId,
                  titleAr: msg.titleAr,
                  titleEn: msg.titleEn,
                  bodyAr: msg.bodyAr,
                  bodyEn: msg.bodyEn,
                  type: 'order',
                },
              });
            }
          }
        }
      });

      const updatedShipment = await db.shipment.findUnique({
        where: { id },
        include: {
          order: { select: { orderNumber: true, status: true } },
          carrier: { select: { nameAr: true, nameEn: true, code: true } },
          logs: { orderBy: { occurredAt: 'desc' } },
        },
      });
      return NextResponse.json(serializeDecimal(updatedShipment));
    }

    // No status change — plain field update.
    const updatedShipment = await db.shipment.update({
      where: { id },
      data: updateData,
      include: {
        order: { select: { orderNumber: true, status: true } },
        carrier: { select: { nameAr: true, nameEn: true, code: true } },
        logs: { orderBy: { occurredAt: 'desc' } },
      },
    });

    return NextResponse.json(serializeDecimal(updatedShipment));
  } catch (error) {
    if (error instanceof OrderSideEffectError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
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
