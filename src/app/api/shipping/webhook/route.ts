import { NextRequest, NextResponse } from 'next/server';
import { createHmac, timingSafeEqual } from 'crypto';
import { db } from '@/lib/db';
import { getCarrierAdapter } from '@/lib/shipping-integration';
import {
  releaseOrderStock,
  releaseCouponForOrder,
  reverseLoyaltyForOrder,
  deductStockOnDelivery,
  OrderSideEffectError,
  type OrderForSideEffects,
} from '@/lib/order-side-effects';
import { refundOrderOnCancellation } from '@/lib/refunds';
import { isDbDeadlock } from '@/lib/order-side-effects';

export const dynamic = "force-dynamic";

// ─── Simple webhook signature validation ──────────────────────
function validateWebhookSignature(
  _carrierCode: string,
  rawBody: string,
  signature: string,
  secret: string
): boolean {
  try {
    // Simple HMAC-based validation, constant-time comparison
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length) return false;
    return timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
}

// ─── CORS Headers ─────────────────────────────────────────
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Carrier-Signature',
};

export async function OPTIONS() {
  return NextResponse.json({}, { status: 204, headers: corsHeaders });
}

// ─── POST: Webhook for carrier status updates ───────────────────
// Enhanced to handle webhooks from different carriers with signature validation
export async function POST(request: NextRequest) {
  try {
    // Extract carrier signature header for validation
    const carrierSignature = request.headers.get('X-Carrier-Signature') || '';
    const carrierCode = request.headers.get('X-Carrier-Code') || '';

    const body = await request.json();

    // ─── Handle both unified and carrier-specific webhook formats ───
    let trackingNumber: string;
    let status: string;
    let location: string | undefined;
    let descriptionAr: string | undefined;
    let descriptionEn: string | undefined;
    let latitude: number | undefined;
    let longitude: number | undefined;
    let actualDelivery: Date | undefined;
    let failureReason: string | undefined;
    let waybillNumber: string | undefined;
    let resolvedCarrierCode: string;
    // F-9: explicit COD collection evidence. `delivered` alone NEVER implies
    // collection — the order becomes paid only when the carrier event carries
    // codCollected === true (or a later confirmation event does).
    let codCollectedExplicit = false;

    // Check if this is a carrier-specific format
    if (carrierCode) {
      // Carrier-specific webhook (e.g., Libya Express sends its own format)
      resolvedCarrierCode = carrierCode;
      const parsed = parseCarrierSpecificWebhook(carrierCode, body);
      trackingNumber = parsed.trackingNumber;
      status = parsed.status;
      location = parsed.location;
      descriptionAr = parsed.descriptionAr;
      descriptionEn = parsed.descriptionEn;
      latitude = parsed.latitude;
      longitude = parsed.longitude;
      actualDelivery = parsed.actualDelivery;
      failureReason = parsed.failureReason;
      waybillNumber = parsed.waybillNumber;
    } else {
      // Unified format (backward compatible)
      resolvedCarrierCode = body.carrierCode || '';
      trackingNumber = body.trackingNumber || '';
      status = body.status || '';
      location = body.location;
      descriptionAr = body.descriptionAr;
      descriptionEn = body.descriptionEn;
      latitude = body.latitude;
      longitude = body.longitude;
      actualDelivery = body.actualDelivery ? new Date(body.actualDelivery) : undefined;
      failureReason = body.failureReason;
      waybillNumber = body.waybillNumber;
      codCollectedExplicit = body.codCollected === true;
    }

    if (!resolvedCarrierCode || !trackingNumber || !status) {
      return NextResponse.json(
        { error: 'carrierCode, trackingNumber, and status are required' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ─── Verify carrier exists ───────────────────────────────────
    const carrier = await db.shippingCarrier.findUnique({
      where: { code: resolvedCarrierCode },
    });

    if (!carrier) {
      return NextResponse.json(
        { error: 'Unknown carrier' },
        { status: 404, headers: corsHeaders }
      );
    }

    // ─── Validate webhook signature if carrier has API integration ───
    // Integrated carriers with a configured secret MUST send a valid signature
    // (previously the check was skipped entirely when the header was absent).
    if (carrier.isIntegrated && carrier.apiSecret) {
      if (!carrierSignature) {
        return NextResponse.json(
          { error: 'Missing webhook signature' },
          { status: 401, headers: corsHeaders }
        );
      }
      const rawBody = JSON.stringify(body);
      const isValid = validateWebhookSignature(
        resolvedCarrierCode,
        rawBody,
        carrierSignature,
        carrier.apiSecret
      );

      if (!isValid) {
        console.warn(`[SHIPPING_WEBHOOK] Invalid signature for carrier ${resolvedCarrierCode}`);
        return NextResponse.json(
          { error: 'Invalid webhook signature' },
          { status: 401, headers: corsHeaders }
        );
      }
    }

    // ─── Find shipment by tracking number ────────────────────────
    const shipment = await db.shipment.findFirst({
      where: { trackingNumber },
      include: { order: true },
    });

    if (!shipment) {
      return NextResponse.json(
        { error: 'Shipment not found' },
        { status: 404, headers: corsHeaders }
      );
    }

    // ─── Validate status ─────────────────────────────────────────
    const validStatuses = ['picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'failed', 'returned'];
    if (!validStatuses.includes(status)) {
      return NextResponse.json(
        { error: `Invalid status: ${status}. Valid statuses: ${validStatuses.join(', ')}` },
        { status: 400, headers: corsHeaders }
      );
    }

    // ─── Auto-translate status descriptions if not provided ──────
    if (!descriptionAr || !descriptionEn) {
      const statusDescriptions = getStatusDescriptions(status, carrier.nameAr, carrier.nameEn);
      descriptionAr = descriptionAr || statusDescriptions.descriptionAr;
      descriptionEn = descriptionEn || statusDescriptions.descriptionEn;
    }

    // ─── Create shipment log and update shipment ─────────────────
    await db.$transaction(async (tx) => {
      // Create shipment log
      await tx.shipmentLog.create({
        data: {
          shipmentId: shipment.id,
          status,
          location: location || null,
          descriptionAr: descriptionAr || null,
          descriptionEn: descriptionEn || null,
          latitude: latitude || null,
          longitude: longitude || null,
        },
      });

      // Update shipment
      const updateData: Record<string, unknown> = {
        status,
        lastSyncedAt: new Date(),
      };

      if (waybillNumber) updateData.waybillNumber = waybillNumber;
      if (failureReason) updateData.failureReason = failureReason;
      if (status === 'picked_up') updateData.actualPickup = actualDelivery || new Date();
      if (status === 'delivered') {
        updateData.actualDelivery = actualDelivery || new Date();
        // F-9: NO inference from codAmount > 0 — collection is recorded ONLY
        // on explicit carrier evidence. An unconfirmed delivery stays
        // codCollected=false and is flagged by REC-10 until proven.
        if (codCollectedExplicit) {
          updateData.codCollected = true;
        }
      }
      if (status === 'failed') updateData.failedAttempts = { increment: 1 };

      await tx.shipment.update({
        where: { id: shipment.id },
        data: updateData,
      });

      // ─── Update order status based on shipment status ────────────
      // C-02/I-03/I-05: the webhook now applies the SAME guarded effect
      // machines as the admin path — COD collection marks the order PAID,
      // delivery deducts stock+reservation atomically, and a return of an
      // UNDELIVERED order cancels it with the full refund chain. A return
      // AFTER delivery is flagged for inspection and NEVER auto-restocks.
      const orderStatusMap: Record<string, string> = {
        picked_up: 'shipped',
        in_transit: 'shipped',
        out_for_delivery: 'shipped',
        delivered: 'delivered',
        failed: 'shipped',
      };

      const isReturnEvent = status === 'returned';
      const returnCancellableStatuses = ['pending', 'confirmed', 'processing', 'shipped'];
      const orderCtx = async (): Promise<OrderForSideEffects> => {
        const items = await tx.orderItem.findMany({
          where: { orderId: shipment.orderId },
          select: { productId: true, quantity: true },
        });
        return {
          id: shipment.order.id,
          userId: shipment.order.userId,
          orderNumber: shipment.order.orderNumber,
          couponId: shipment.order.couponId,
          currency: shipment.order.currency,
          items,
        };
      };

      const createStatusLog = async (noteStatus: string, note: string) => {
        await tx.orderStatusLog.create({
          data: {
            orderId: shipment.orderId,
            status: noteStatus,
            note,
          },
        });
      };

      const notifyCustomer = async (msg: { titleAr: string; titleEn: string; bodyAr: string; bodyEn: string }) => {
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
      };

      const returnedMessages = {
        titleAr: 'تم إرجاع الشحنة',
        titleEn: 'Shipment Returned',
        bodyAr: `تم إرجاع شحنة طلبك رقم ${shipment.order.orderNumber}`,
        bodyEn: `Your shipment for order #${shipment.order.orderNumber} has been returned`,
      };

      if (isReturnEvent) {
        if (returnCancellableStatuses.includes(shipment.order.status)) {
          // I-05: goods came back for an UNDELIVERED order → cancel with the
          // full guarded chain (stock release, coupon release, loyalty
          // reversal, wallet refund) — exactly the admin/customer machine.
          const ctx = await orderCtx();
          const claimed = await tx.order.updateMany({
            where: { id: shipment.orderId, status: shipment.order.status },
            data: { status: 'cancelled', cancelledAt: new Date() },
          });
          if (claimed.count !== 1) {
            throw new OrderSideEffectError(
              'ORDER_STATE_CONFLICT',
              'Order status changed concurrently while processing the return webhook'
            );
          }
          await releaseOrderStock(tx, ctx, 'Stock released due to shipment return (carrier webhook)');
          await releaseCouponForOrder(tx, ctx);
          await reverseLoyaltyForOrder(
            tx,
            ctx,
            `Points reversed due to shipment return of order #${shipment.order.orderNumber}`
          );
          // F-3/F-8: the SAME unified cancellation-refund machine as the
          // customer/admin paths — wallet CAS + wallet ledger + FORMAL Refund
          // row + roll-up + audit, inside THIS transaction.
          await refundOrderOnCancellation(tx, {
            order: {
              id: shipment.order.id,
              userId: shipment.order.userId,
              orderNumber: shipment.order.orderNumber,
              currency: shipment.order.currency,
            },
            reason: 'Shipment returned to sender — wallet payment refunded',
            actorId: null,
          });
          await createStatusLog('cancelled', `[Webhook] Carrier ${resolvedCarrierCode}: returned — order cancelled, stock released, wallet refunded`);
          await notifyCustomer(returnedMessages);
        } else if (shipment.order.status === 'delivered') {
          // Post-delivery return: NEVER auto-restock (owner rule: inspection
          // first). No ReturnCase/Inspection models exist — the audit log is
          // the explicit pending-inspection record for the manual decision
          // (return_to_available / return_writeoff via admin inventory).
          await tx.auditLog.create({
            data: {
              userId: null,
              action: 'RETURN_AWAITING_INSPECTION',
              entity: 'Shipment',
              entityId: shipment.id,
              details: `Shipment ${shipment.trackingNumber} (order ${shipment.order.orderNumber}) returned AFTER delivery — goods awaiting inspection; no automatic restock. Decide via admin inventory (return/return_writeoff).`,
            },
          });
          await notifyCustomer(returnedMessages);
        }
        // Other order states (cancelled/refunded/…): financial effects already
        // applied by their own guarded paths — nothing to do here.
      } else {
        const newOrderStatus = orderStatusMap[status];
        if (newOrderStatus && newOrderStatus !== shipment.order.status) {
          // C-02/F-9: the order becomes PAID only when the carrier event
          // carries EXPLICIT collection evidence (codCollected === true) —
          // never inferred from the delivered status alone.
          const codCollectedNow =
            status === 'delivered' &&
            codCollectedExplicit &&
            shipment.order.paymentMethod === 'cod' &&
            !['paid', 'refunded', 'partially_refunded'].includes(shipment.order.paymentStatus);

          const claimed = await tx.order.updateMany({
            where: { id: shipment.orderId, status: shipment.order.status },
            data: {
              status: newOrderStatus,
              ...(newOrderStatus === 'delivered' ? { deliveredAt: new Date() } : {}),
              ...(codCollectedNow ? { paymentStatus: 'paid' } : {}),
            },
          });
          if (claimed.count !== 1) {
            throw new OrderSideEffectError(
              'ORDER_STATE_CONFLICT',
              'Order status changed concurrently while processing the carrier webhook'
            );
          }

          // I-03/S9: delivery must deduct stock+reservation through the SAME
          // guarded machine as the admin path — no free goods via webhook.
          // EXCEPTION (C-02): the carrier's delivery is a PHYSICAL FACT that
          // must be recorded even when a pre-existing data drift means there
          // is no reservation to consume (e.g. a manually-created shipment
          // for an order whose reservation was never recorded). In that case
          // the deduction is skipped with a LOUD audit flag for manual
          // correction — never a silent clamp, never a rejected real event.
          if (status === 'delivered') {
            try {
              await deductStockOnDelivery(tx, await orderCtx(), null);
            } catch (stockErr) {
              if (
                stockErr instanceof OrderSideEffectError &&
                stockErr.code === 'STOCK_DEDUCT_FAILED'
              ) {
                await tx.auditLog.create({
                  data: {
                    userId: null,
                    action: 'DELIVERY_STOCK_INCONSISTENT',
                    entity: 'Shipment',
                    entityId: shipment.id,
                    details: `Delivery recorded for order ${shipment.order.orderNumber} but the stock/reservation CAS failed (${stockErr.message}). Stock was NOT deducted — manual inventory correction required.`,
                  },
                });
              } else {
                throw stockErr;
              }
            }
          }

          await createStatusLog(
            newOrderStatus,
            `[Webhook] Carrier ${resolvedCarrierCode}: ${status}${location ? ` at ${location}` : ''}`
          );

          // ─── Send customer notification for key status changes ──────
          const statusMessages: Record<string, { titleAr: string; titleEn: string; bodyAr: string; bodyEn: string }> = {
            picked_up: {
              titleAr: 'تم استلام شحنتك',
              titleEn: 'Shipment Picked Up',
              bodyAr: `شحنة طلبك رقم ${shipment.order.orderNumber} تم استلامها بواسطة ${carrier.nameAr}`,
              bodyEn: `Your shipment for order #${shipment.order.orderNumber} has been picked up by ${carrier.nameEn}`,
            },
            out_for_delivery: {
              titleAr: 'شحنتك في الطريق إليك!',
              titleEn: 'Your Shipment is Out for Delivery!',
              bodyAr: `شحنة طلبك رقم ${shipment.order.orderNumber} خرجت للتوصيل عبر ${carrier.nameAr}`,
              bodyEn: `Your shipment for order #${shipment.order.orderNumber} is out for delivery via ${carrier.nameEn}`,
            },
            delivered: {
              titleAr: 'تم تسليم شحنتك بنجاح',
              titleEn: 'Your Shipment Has Been Delivered',
              bodyAr: `تم تسليم شحنة طلبك رقم ${shipment.order.orderNumber} بنجاح. شكراً لتسوقك معنا!`,
              bodyEn: `Your shipment for order #${shipment.order.orderNumber} has been delivered. Thank you for shopping with us!`,
            },
            failed: {
              titleAr: 'فشل تسليم الشحنة',
              titleEn: 'Delivery Attempt Failed',
              bodyAr: `فشل تسليم شحنة طلبك رقم ${shipment.order.orderNumber}. سيتم إعادة المحاولة`,
              bodyEn: `Delivery attempt failed for order #${shipment.order.orderNumber}. Will retry`,
            },
          };

          const msg = statusMessages[status];
          if (msg) {
            await notifyCustomer(msg);
          }
        } else if (status === 'delivered' && codCollectedExplicit && !shipment.codCollected) {
          // F-9 late confirmation: the order was ALREADY delivered and the
          // carrier (or admin re-send) now confirms the cash collection
          // (end-of-day settlement). Confirm idempotently — exactly ONE
          // 'paid' transition ever.
          const paidClaim = await tx.order.updateMany({
            where: { id: shipment.orderId, paymentStatus: 'pending' },
            data: { paymentStatus: 'paid' },
          });
          if (paidClaim.count === 1) {
            await tx.orderStatusLog.create({
              data: {
                orderId: shipment.orderId,
                status: 'paid',
                note: `[Webhook] COD collection confirmed by carrier ${resolvedCarrierCode}`,
              },
            });
            await tx.auditLog.create({
              data: {
                userId: null,
                action: 'COD_COLLECTION_CONFIRMED',
                entity: 'Shipment',
                entityId: shipment.id,
                details: JSON.stringify({
                  orderId: shipment.orderId,
                  orderNumber: shipment.order.orderNumber,
                  evidence: 'carrier-webhook-explicit',
                  paymentStatusAfter: 'paid',
                }),
                ip: null,
              },
            });
          }
        }
      }
    });

    return NextResponse.json(
      { success: true, shipmentId: shipment.id, status },
      { headers: corsHeaders }
    );
  } catch (error) {
    if (error instanceof OrderSideEffectError) {
      // Financial/stock integrity conflicts (e.g. order status changed
      // concurrently) are 409 — the carrier must not blindly replay them.
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 409, headers: corsHeaders }
      );
    }
    if (isDbDeadlock(error)) {
      // F-7/PG: a deadlock victim rolled back completely — the carrier may
      // safely replay the event (its effects are idempotent by design).
      return NextResponse.json(
        { error: 'Concurrent update conflict — nothing was applied. Replay the event.', code: 'DEADLOCK_RETRY' },
        { status: 409, headers: corsHeaders }
      );
    }
    console.error('[SHIPPING_WEBHOOK_POST]', error);
    return NextResponse.json(
      { error: 'Webhook processing failed' },
      { status: 500, headers: corsHeaders }
    );
  }
}

// ─── Helper: Parse carrier-specific webhook formats ───────
function parseCarrierSpecificWebhook(
  carrierCode: string,
  body: Record<string, any>
): {
  trackingNumber: string;
  status: string;
  location?: string;
  descriptionAr?: string;
  descriptionEn?: string;
  latitude?: number;
  longitude?: number;
  actualDelivery?: Date;
  failureReason?: string;
  waybillNumber?: string;
} {
  // Each carrier may send webhooks in a different format
  // Normalize them into our standard format

  switch (carrierCode) {
    case 'libya_express':
    case 'libya-express': {
      // Libya Express format
      return {
        trackingNumber: body.tracking_id || body.trackingNumber || '',
        status: mapLibyaExpressStatus(body.event_type || body.status || ''),
        location: body.hub_name || body.location,
        descriptionAr: body.description_ar || body.descriptionAr,
        descriptionEn: body.description_en || body.descriptionEn,
        latitude: body.lat || body.latitude,
        longitude: body.lng || body.longitude,
        actualDelivery: body.delivered_at ? new Date(body.delivered_at) : undefined,
        failureReason: body.failure_reason || body.failureReason,
        waybillNumber: body.waybill || body.waybillNumber,
      };
    }

    case 'libya_post':
    case 'libya-post': {
      // Libya Post format
      return {
        trackingNumber: body.barcode || body.trackingNumber || '',
        status: mapLibyaPostStatus(body.state || body.status || ''),
        location: body.office_name || body.location,
        descriptionAr: body.note_ar || body.descriptionAr,
        descriptionEn: body.note_en || body.descriptionEn,
        actualDelivery: body.delivery_date ? new Date(body.delivery_date) : undefined,
        failureReason: body.fail_reason || body.failureReason,
        waybillNumber: body.shipment_no || body.waybillNumber,
      };
    }

    default: {
      // Generic format - pass through
      return {
        trackingNumber: body.trackingNumber || body.tracking_id || '',
        status: body.status || body.event_type || '',
        location: body.location || body.hub_name,
        descriptionAr: body.descriptionAr || body.description_ar,
        descriptionEn: body.descriptionEn || body.description_en,
        latitude: body.latitude || body.lat,
        longitude: body.longitude || body.lng,
        actualDelivery: body.actualDelivery ? new Date(body.actualDelivery) : undefined,
        failureReason: body.failureReason || body.failure_reason,
        waybillNumber: body.waybillNumber || body.waybill,
      };
    }
  }
}

// ─── Carrier-specific status mappers ──────────────────────
function mapLibyaExpressStatus(status: string): string {
  const map: Record<string, string> = {
    'PICKED_UP': 'picked_up',
    'pickup': 'picked_up',
    'IN_TRANSIT': 'in_transit',
    'transit': 'in_transit',
    'OUT_FOR_DELIVERY': 'out_for_delivery',
    'delivering': 'out_for_delivery',
    'DELIVERED': 'delivered',
    'delivered': 'delivered',
    'FAILED': 'failed',
    'failed': 'failed',
    'RETURNED': 'returned',
    'returned': 'returned',
  };
  return map[status] || status;
}

function mapLibyaPostStatus(status: string): string {
  const map: Record<string, string> = {
    'RECEIVED': 'picked_up',
    'received': 'picked_up',
    'ON_THE_WAY': 'in_transit',
    'on_the_way': 'in_transit',
    'DELIVERING': 'out_for_delivery',
    'delivering': 'out_for_delivery',
    'DELIVERED': 'delivered',
    'delivered': 'delivered',
    'UNDELIVERED': 'failed',
    'undelivered': 'failed',
    'RETURNED': 'returned',
    'returned': 'returned',
  };
  return map[status] || status;
}

// ─── Helper: Get default status descriptions ──────────────
function getStatusDescriptions(
  status: string,
  carrierNameAr: string,
  carrierNameEn: string
): { descriptionAr: string; descriptionEn: string } {
  const map: Record<string, { descriptionAr: string; descriptionEn: string }> = {
    picked_up: {
      descriptionAr: `تم استلام الشحنة بواسطة ${carrierNameAr}`,
      descriptionEn: `Shipment picked up by ${carrierNameEn}`,
    },
    in_transit: {
      descriptionAr: `الشحنة في الطريق عبر ${carrierNameAr}`,
      descriptionEn: `Shipment in transit via ${carrierNameEn}`,
    },
    out_for_delivery: {
      descriptionAr: `الشحنة خرجت للتوصيل عبر ${carrierNameAr}`,
      descriptionEn: `Shipment out for delivery via ${carrierNameEn}`,
    },
    delivered: {
      descriptionAr: `تم تسليم الشحنة بنجاح عبر ${carrierNameAr}`,
      descriptionEn: `Shipment delivered successfully via ${carrierNameEn}`,
    },
    failed: {
      descriptionAr: `فشل تسليم الشحنة عبر ${carrierNameAr}`,
      descriptionEn: `Delivery failed via ${carrierNameEn}`,
    },
    returned: {
      descriptionAr: `تم إرجاع الشحنة عبر ${carrierNameAr}`,
      descriptionEn: `Shipment returned via ${carrierNameEn}`,
    },
  };

  return map[status] || {
    descriptionAr: `تحديث حالة الشحنة: ${status}`,
    descriptionEn: `Shipment status update: ${status}`,
  };
}
