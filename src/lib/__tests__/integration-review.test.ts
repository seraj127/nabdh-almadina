// @vitest-environment node
/**
 * Independent integration review tests — أمر المراجعة التكاملية النهائية
 * (المالية والدفع والمخزون).
 *
 * Runs against a DEDICATED throwaway SQLite DB
 * (db/integration-review-test.db created by `prisma db push`) — the dev DB
 * (db/custom.db) is never touched.
 *
 * Coverage map (owner review sections):
 *  §2 ledger   : L-01..L-09 — journal balance/post/void/concurrency/out-ledger
 *  §3 wallet   : W-01..W-06 — formal refund guards, idempotency key, rollback
 *  §4 payments : P-01..P-07 — ezonepay polling (= webhook-equivalent), signature,
 *                              amounts, expiry/revival, retries, parallel links
 *  §5 inventory: I-01..I-06 — concurrent last unit, delivery deduct, returns,
 *                              webhook signature reachability
 *  §6 composite: C-01..C-04 — COD delivery, mid-tx failure rollback, detectors
 *
 * INVARIANT-ENCODED TESTS: these tests assert the CORRECT financial invariants
 * from the owner's order. A failure here is a proven defect, not test noise.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.DATABASE_URL = 'file:/home/z/my-project/db/integration-review-test.db?connection_limit=1';
delete process.env.SUPABASE_DATABASE_URL;
process.env.JWT_SECRET ||= 'vitest-jwt-secret-key-for-testing-only-32chars';

import { db } from '@/lib/db';
import { createSessionToken } from '@/lib/jwt-session';
import { NextRequest } from 'next/server';

// ─── Route handlers under test ─────────────────────────────────────────
import { POST as journalPost, PATCH as journalPatch, DELETE as journalDelete } from '@/app/api/admin/financial/journal/route';
import { POST as ledgerAcctPost, PATCH as ledgerAcctPatch, DELETE as ledgerAcctDelete } from '@/app/api/admin/financial/ledger/route';
import { POST as createOrder } from '@/app/api/orders/route';
import { POST as customerCancel } from '@/app/api/orders/[id]/cancel/route';
import { PATCH as adminShipmentPatch } from '@/app/api/admin/shipping/shipments/route';
import * as orderSideEffects from '@/lib/order-side-effects';
import { PATCH as adminOrderPatch } from '@/app/api/admin/orders/[id]/route';
import { POST as refundPost } from '@/app/api/admin/orders/[id]/refund/route';
import { POST as shippingWebhook } from '@/app/api/shipping/webhook/route';
import { POST as ezpInitiate } from '@/app/api/payment/ezonepay/initiate/route';
import { GET as ezpStatus } from '@/app/api/payment/ezonepay/status/[ref]/route';
import {
  refreshEzonePayTransaction,
  computeEzonePayToken,
  getEzonePayConfig,
} from '@/lib/payments/ezonepay';
import { createRefundWithGuards, RefundError } from '@/lib/refunds';
import { runPaymentReconciliation } from '@/lib/reconciliation';

// ─── Helpers ─────────────────────────────────────────────────────────────
let counter = 0;
const uniq = (p: string) => `${p}-${Date.now()}-${counter++}`;

async function mkUser(role: 'customer' | 'admin' = 'customer', extra: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      phone: uniq('091') + '0000',
      name: 'Rev ' + counter,
      role,
      walletBalance: 0,
      loyaltyPoints: 0,
      ...extra,
    },
  });
}

async function token(user: { id: string; role: string; phone: string }, platform: 'web' | 'admin' = 'web') {
  return createSessionToken(user, platform);
}

function req(url: string, opts: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest('http://localhost:3000' + url, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

const json = async (res: Response) => ({ status: res.status, body: await res.json().catch(() => ({})) });

async function mkCategory() {
  return db.category.create({ data: { nameAr: 'مراجعة', nameEn: 'Review', slug: uniq('slug') } });
}

async function mkProduct(catId: string, stock: number, price = 50) {
  return db.product.create({
    data: {
      categoryId: catId,
      nameAr: 'منتج مراجعة',
      nameEn: 'Review product',
      sku: uniq('SKU'),
      price,
      images: '[]',
      stock,
      reservedStock: 0,
    },
  });
}

async function mkZone(city: string, fee = 8) {
  return db.deliveryZone.create({
    data: { nameAr: uniq('منطقة'), nameEn: uniq('Zone'), city, area: null, fee, freeAbove: 100, isActive: true },
  });
}

interface MkOrderExtra {
  status?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  couponId?: string | null;
}

async function mkOrder(userId: string, items: { productId: string; quantity: number; price?: number }[], extra: MkOrderExtra = {}) {
  const orderItems = items.map((i) => ({
    productId: i.productId,
    nameAr: 'منتج',
    nameEn: 'Product',
    price: i.price ?? 50,
    quantity: i.quantity,
    total: (i.price ?? 50) * i.quantity,
  }));
  const subtotal = orderItems.reduce((s, i) => s + Number(i.total), 0);
  return db.order.create({
    data: {
      userId,
      orderNumber: uniq('NM'),
      status: extra.status ?? 'pending',
      paymentMethod: extra.paymentMethod ?? 'cod',
      paymentStatus: extra.paymentStatus ?? 'pending',
      subtotal,
      deliveryFee: 8,
      discount: 0,
      total: subtotal + 8,
      currency: 'LYD',
      couponId: extra.couponId ?? null,
      items: { create: orderItems },
    },
    include: { items: true },
  });
}

async function mkWalletPayment(orderId: string, userId: string, amount: number) {
  return db.paymentTransaction.create({
    data: { orderId, userId, amount, currency: 'LYD', method: 'wallet', status: 'completed', gatewayName: 'wallet', paidAt: new Date() },
  });
}

async function mkLedgerAccounts() {
  const [cash, revenue] = await Promise.all([
    db.ledgerAccount.create({ data: { code: uniq('1'), nameAr: 'نقد', nameEn: 'Cash', type: 'asset', category: 'current_asset' } }),
    db.ledgerAccount.create({ data: { code: uniq('2'), nameAr: 'إيراد', nameEn: 'Revenue', type: 'revenue', category: 'operating_revenue' } }),
  ]);
  return { cash, revenue };
}

function journalDraft(cashId: string, revenueId: string, amount: number, descriptionAr = 'قيد مراجعة') {
  return {
    descriptionAr,
    entryDate: new Date().toISOString(),
    lines: [
      { accountId: cashId, debit: amount, credit: 0 },
      { accountId: revenueId, debit: 0, credit: amount },
    ],
  };
}

// ─── EZonePay stub gateway (contract v1.4) ──────────────────────────────
// Fully controllable in-process gateway: /payment-link/new, /payment-link/{id},
// /payment-link/{id}/transactions.
const gw = {
  failNew: false,          // /new returns 500
  detailDown: false,      // /payment-link/{id} returns 500
  usage: 0,
  totalPaid: 0,
  nextId: 1,
  // F-4 evidence echo: when non-empty, the stub detail response includes
  // these fields so the amount/currency/reference guards can be exercised.
  currency: '',
  reference: '',
};
let stubUrl = '';

async function startStub() {
  const server = http.createServer((reqMsg, res) => {
    const url = reqMsg.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (reqMsg.method === 'POST' && url === '/payment-link/new') {
      if (gw.failNew) { res.statusCode = 500; res.end(JSON.stringify({ message: 'stub down' })); return; }
      const id = gw.nextId++;
      res.end(JSON.stringify({ data: { id, link: `http://stub.example/pay/${id}` } }));
      return;
    }
    const m = url.match(/^\/payment-link\/(\d+)$/);
    if (reqMsg.method === 'GET' && m) {
      if (gw.detailDown) { res.statusCode = 500; res.end(JSON.stringify({ message: 'detail down' })); return; }
      const detail: Record<string, unknown> = { currentUsageCount: gw.usage, totalAmountPaid: gw.totalPaid };
      if (gw.currency) detail.currency = gw.currency;
      if (gw.reference) detail.orderReference = gw.reference;
      res.end(JSON.stringify({ data: detail }));
      return;
    }
    if (reqMsg.method === 'GET' && url.match(/^\/payment-link\/\d+\/transactions/)) {
      res.end(JSON.stringify({ items: gw.usage > 0 ? [{ id: 'stub-txn' }] : [] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  stubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return server;
}

let stubServer: http.Server | null = null;

// ─── Fixtures ───────────────────────────────────────────────────────────
let admin: { id: string; role: string; phone: string };
let adminCookie: string;
let catId: string;

beforeAll(async () => {
  // Cross-run hygiene: wipe the throwaway DB at the START too — a previously
  // failed run may have left partial fixtures behind.
  await db.refund.deleteMany({});
  await db.paymentTransaction.deleteMany({});
  await db.walletTransaction.deleteMany({});
  await db.loyaltyTransaction.deleteMany({});
  await db.inventoryMovement.deleteMany({});
  await db.orderStatusLog.deleteMany({});
  await db.shipmentLog.deleteMany({});
  await db.shipment.deleteMany({});
  await db.shippingCarrier.deleteMany({});
  await db.journalEntry.deleteMany({});
  await db.ledgerAccount.deleteMany({});
  await db.orderItem.deleteMany({});
  await db.address.deleteMany({});
  await db.order.deleteMany({});
  await db.coupon.deleteMany({});
  await db.product.deleteMany({});
  await db.category.deleteMany({});
  await db.deliveryZone.deleteMany({});
  await db.notification.deleteMany({});
  await db.auditLog.deleteMany({});
  await db.userSession.deleteMany({});
  await db.user.deleteMany({});

  process.env.EZONEPAY_MODE = 'mock';
  stubServer = await startStub();
  process.env.EZONEPAY_MOCK_BASE_URL = stubUrl;

  admin = await mkUser('admin');
  adminCookie = `admin_session=${await token(admin, 'admin')}`;
  catId = (await mkCategory()).id;
  await mkZone('طرابلس');
});

afterAll(async () => {
  await new Promise<void>((resolve) => stubServer?.close(() => resolve()));
  // Wipe the throwaway DB so the suite can be re-run cleanly.
  await db.refund.deleteMany({});
  await db.paymentTransaction.deleteMany({});
  await db.walletTransaction.deleteMany({});
  await db.loyaltyTransaction.deleteMany({});
  await db.inventoryMovement.deleteMany({});
  await db.orderStatusLog.deleteMany({});
  await db.shipmentLog.deleteMany({});
  await db.shipment.deleteMany({});
  await db.shippingCarrier.deleteMany({});
  await db.journalEntry.deleteMany({});
  await db.ledgerAccount.deleteMany({});
  await db.orderItem.deleteMany({});
  await db.order.deleteMany({});
  await db.coupon.deleteMany({});
  await db.product.deleteMany({});
  await db.category.deleteMany({});
  await db.deliveryZone.deleteMany({});
  await db.notification.deleteMany({});
  await db.auditLog.deleteMany({});
  await db.userSession.deleteMany({});
  await db.user.deleteMany({});
  await db.$disconnect();
});

// ═════════════════════════════════════════════════════════════════════════
// §2 — Dafar muhasabi (journal ledger)
// ═════════════════════════════════════════════════════════════════════════
describe('§2 journal ledger review', () => {
  it('L-01 unbalanced draft is rejected (400) and nothing is created', async () => {
    const { cash, revenue } = await mkLedgerAccounts();
    const res = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie,
        body: {
          descriptionAr: 'غير متوازن',
          entryDate: new Date().toISOString(),
          lines: [
            { accountId: cash.id, debit: 100, credit: 0 },
            { accountId: revenue.id, debit: 0, credit: 90 },
          ],
        },
      }))
    );
    expect(res.status).toBe(400);
    const count = await db.journalEntry.count({ where: { descriptionAr: 'غير متوازن' } });
    expect(count).toBe(0);
  });

  it('L-02 draft creation does not touch balances; posting applies per account type', async () => {
    const { cash, revenue } = await mkLedgerAccounts();
    const created = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 100),
      }))
    );
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('draft');

    let c = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    let r = await db.ledgerAccount.findUniqueOrThrow({ where: { id: revenue.id } });
    expect(Number(c.balance)).toBe(0);
    expect(Number(r.balance)).toBe(0);

    const posted = await json(
      await journalPatch(req('/api/admin/financial/journal', {
        method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'posted' },
      }))
    );
    expect(posted.status).toBe(200);

    c = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    r = await db.ledgerAccount.findUniqueOrThrow({ where: { id: revenue.id } });
    expect(Number(c.balance)).toBe(100); // asset: debit +
    expect(Number(r.balance)).toBe(100); // revenue: credit +
  });

  it('L-03 CONCURRENT posting of the same draft applies the balance effect EXACTLY ONCE', async () => {
    const { cash, revenue } = await mkLedgerAccounts();

    for (let round = 1; round <= 3; round++) {
      const created = await json(
        await journalPost(req('/api/admin/financial/journal', {
          method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 40, `سباق ترحيل ${round}`),
        }))
      );
      expect(created.status).toBe(201);

      const [a, b] = await Promise.all([
        journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'posted' } })),
        journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'posted' } })),
      ]);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([200, 409]); // exactly ONE successful post per entry

      const c = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
      const r = await db.ledgerAccount.findUniqueOrThrow({ where: { id: revenue.id } });
      expect(Number(c.balance)).toBe(40 * round); // no double-posting of balances
      expect(Number(r.balance)).toBe(40 * round);
    }
  });

  it('L-04 void reverses balances exactly once; draft→void and re-void rejected with no effect', async () => {
    const { cash, revenue } = await mkLedgerAccounts();
    const created = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 60, 'قيد إلغاء'),
      }))
    );
    const draftVoid = await json(
      await journalPatch(req('/api/admin/financial/journal', {
        method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'voided' },
      }))
    );
    expect(draftVoid.status).toBe(400); // draft → voided not allowed

    await journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'posted' } }));

    const voided = await json(
      await journalPatch(req('/api/admin/financial/journal', {
        method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'voided' },
      }))
    );
    expect(voided.status).toBe(200);

    const c = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    const r = await db.ledgerAccount.findUniqueOrThrow({ where: { id: revenue.id } });
    expect(Number(c.balance)).toBe(0);
    expect(Number(r.balance)).toBe(0);

    const reVoid = await json(
      await journalPatch(req('/api/admin/financial/journal', {
        method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'voided' },
      }))
    );
    expect(reVoid.status).toBe(400); // already voided — no second reversal
    const c2 = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    expect(Number(c2.balance)).toBe(0);
  });

  it('L-05 posted entries cannot be deleted; drafts can', async () => {
    const { cash, revenue } = await mkLedgerAccounts();
    const created = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 10, 'قيد حذف'),
      }))
    );
    await journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'posted' } }));
    const delPosted = await json(
      await journalDelete(req('/api/admin/financial/journal', { method: 'DELETE', cookie: adminCookie, body: { id: created.body.id } }))
    );
    expect(delPosted.status).toBe(400);

    const draft = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 5, 'مسودة حذف'),
      }))
    );
    const delDraft = await json(
      await journalDelete(req('/api/admin/financial/journal', { method: 'DELETE', cookie: adminCookie, body: { id: draft.body.id } }))
    );
    expect(delDraft.status).toBe(200);
  });

  it('L-06 account balance always equals the sum of EFFECTIVE posted lines (post + void cycles)', async () => {
    const { cash, revenue } = await mkLedgerAccounts();
    const e1 = await json(await journalPost(req('/api/admin/financial/journal', { method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 100, 'ثابت') })));
    const e2 = await json(await journalPost(req('/api/admin/financial/journal', { method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 30, 'ملغى لاحقاً') })));
    await journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: e1.body.id, status: 'posted' } }));
    await journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: e2.body.id, status: 'posted' } }));
    await journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: e2.body.id, status: 'voided' } }));

    const lines = await db.journalEntryLine.findMany({
      where: { entry: { status: 'posted' }, accountId: cash.id },
      select: { debit: true, credit: true },
    });
    const expected = lines.reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0);
    const cashAcct = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    expect(Number(cashAcct.balance)).toBe(expected);
    expect(expected).toBe(100);
  });

  it('L-07 account with historical entries cannot be hard-deleted (soft-deactivation only)', async () => {
    const { cash, revenue } = await mkLedgerAccounts();
    const created = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 10, 'قيد حساب مستخدم'),
      }))
    );
    const del = await json(
      await ledgerAcctDelete(req('/api/admin/financial/ledger', { method: 'DELETE', cookie: adminCookie, body: { id: cash.id } }))
    );
    expect(del.status).toBe(200);
    expect(del.body.isActive).toBe(false); // deactivated, NOT deleted
    const still = await db.ledgerAccount.findUnique({ where: { id: cash.id } });
    expect(still).not.toBeNull();
    expect(Number(still?.balance)).toBe(Number(del.body.balance));
  });

  it('L-08 account with NO entries is hard-deleted', async () => {
    const { cash } = await mkLedgerAccounts();
    const del = await json(
      await ledgerAcctDelete(req('/api/admin/financial/ledger', { method: 'DELETE', cookie: adminCookie, body: { id: cash.id } }))
    );
    expect(del.status).toBe(200);
    const gone = await db.ledgerAccount.findUnique({ where: { id: cash.id } });
    expect(gone).toBeNull();
  });

  it('L-09 NO path may set an account balance directly outside the ledger (PATCH must reject `balance`)', async () => {
    const { cash } = await mkLedgerAccounts();
    const res = await json(
      await ledgerAcctPatch(req('/api/admin/financial/ledger', {
        method: 'PATCH', cookie: adminCookie, body: { id: cash.id, balance: 999999 },
      }))
    );
    expect(res.status).toBe(400); // direct balance writes must be rejected
    const acct = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    expect(Number(acct.balance)).toBe(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §3 — Wallet & refunds (formal refund entity + idempotency)
// ═════════════════════════════════════════════════════════════════════════
describe('§3 wallet & refund review', () => {
  async function refundableWalletOrder() {
    const user = await mkUser('customer', { walletBalance: 0 });
    const product = await mkProduct(catId, 5, 100);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 100 }], {
      status: 'delivered', paymentStatus: 'paid', paymentMethod: 'wallet',
    });
    await mkWalletPayment(order.id, user.id, 100);
    return { user, product, order };
  }

  it('W-01 formal refund within ceiling succeeds once; wallet ledger matches the Refund ledger', async () => {
    const { user, order } = await refundableWalletOrder();
    const res = await json(
      await refundPost(req(`/api/admin/orders/${order.id}/refund`, {
        method: 'POST', cookie: adminCookie, body: { amount: 60, reason: 'استرداد جزئي مراجعة' },
      }), { params: Promise.resolve({ id: order.id }) })
    );
    expect(res.status).toBe(200);

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(60);
    const walletLedger = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund', reference: order.orderNumber } });
    expect(walletLedger).toHaveLength(1);
    expect(Number(walletLedger[0].amount)).toBe(60);
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(60);
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('partially_refunded');
    expect(Number(o.refundAmount)).toBe(60);
  });

  it('W-02 exceeding the cumulative ceiling → REF-02 with ZERO financial effect', async () => {
    const { user, order } = await refundableWalletOrder();
    const first = await json(
      await refundPost(req(`/api/admin/orders/${order.id}/refund`, {
        method: 'POST', cookie: adminCookie, body: { amount: 80, reason: 'أول' },
      }), { params: Promise.resolve({ id: order.id }) })
    );
    expect(first.status).toBe(200);

    const second = await json(
      await refundPost(req(`/api/admin/orders/${order.id}/refund`, {
        method: 'POST', cookie: adminCookie, body: { amount: 21, reason: 'متجاوز' },
      }), { params: Promise.resolve({ id: order.id }) })
    );
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('REF-02');

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(80); // unchanged by the refused attempt
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
  });

  it('W-03 idempotency key (gatewayRefundId) can NEVER be reused — not even with a different amount', async () => {
    const { user, order } = await refundableWalletOrder();
    const key = uniq('gwr');
    const first = await json(
      await refundPost(req(`/api/admin/orders/${order.id}/refund`, {
        method: 'POST', cookie: adminCookie, body: { amount: 30, reason: 'أصلي', gatewayRefundId: key },
      }), { params: Promise.resolve({ id: order.id }) })
    );
    expect(first.status).toBe(200);

    const second = await json(
      await refundPost(req(`/api/admin/orders/${order.id}/refund`, {
        method: 'POST', cookie: adminCookie, body: { amount: 50, reason: 'مفتاح معاد بمبلغ مختلف', gatewayRefundId: key },
      }), { params: Promise.resolve({ id: order.id }) })
    );
    expect(second.status).toBeGreaterThanOrEqual(400); // rejected (unique constraint)

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(30); // credited ONCE
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0].gatewayRefundId).toBe(key);
  });

  it('W-04 invalid refund requests leave ZERO footprint (REF-01 / REF-05)', async () => {
    const { user, order } = await refundableWalletOrder();
    const badAmount = await json(
      await refundPost(req(`/api/admin/orders/${order.id}/refund`, {
        method: 'POST', cookie: adminCookie, body: { amount: -5, reason: 'سالب' },
      }), { params: Promise.resolve({ id: order.id }) })
    );
    expect(badAmount.status).toBe(400);

    // Non-refundable state: a fresh pending order.
    const user2 = await mkUser();
    const product2 = await mkProduct(catId, 3);
    const pendingOrder = await mkOrder(user2.id, [{ productId: product2.id, quantity: 1 }]);
    const badState = await json(
      await refundPost(req(`/api/admin/orders/${pendingOrder.id}/refund`, {
        method: 'POST', cookie: adminCookie, body: { amount: 10, reason: 'حالة غير قابلة' },
      }), { params: Promise.resolve({ id: pendingOrder.id }) })
    );
    expect(badState.status).toBe(409);
    expect(badState.body.error).toBe('REF-05');

    const refunds = await db.refund.findMany({ where: { orderId: { in: [order.id, pendingOrder.id] } } });
    expect(refunds).toHaveLength(0);
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(0);
  });

  it('W-05 failure INSIDE the caller transaction rolls back the refund AND the wallet credit', async () => {
    const { user, order } = await refundableWalletOrder();
    await expect(
      db.$transaction(async (tx) => {
        await createRefundWithGuards(tx, {
          order: {
            id: order.id, userId: user.id, orderNumber: order.orderNumber, currency: 'LYD',
            paymentMethod: 'wallet', paymentStatus: 'paid', status: 'delivered',
            items: [{ productId: order.items[0].productId, quantity: 1 }],
          },
          amount: 40,
          reason: 'سيُتراجع',
          actorId: admin.id,
        });
        throw new Error('boom-mid-operation');
      })
    ).rejects.toThrow('boom-mid-operation');

    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(0);
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(0);
    const wl = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(wl).toHaveLength(0);
  });

  it('W-06 admin PATCH full-refund path must ALSO write the formal Refund entity (single source of truth)', async () => {
    const user = await mkUser('customer', { walletBalance: 0 });
    const product = await mkProduct(catId, 5, 100);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 100 }], {
      status: 'delivered', paymentStatus: 'paid', paymentMethod: 'wallet',
    });
    await mkWalletPayment(order.id, user.id, 100);

    const res = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, {
          method: 'PATCH', cookie: adminCookie,
          body: { status: 'refunded', refundReason: 'استرداد كامل إداري' },
        }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(200);
    expect(Number(res.body.walletRefunded)).toBe(100);

    // The wallet money moved — the formal refund entity MUST reflect it too.
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(100);

    // And the reconciliation must not report this CURRENT refund as an "old
    // pre-entity wallet refund" (REC-04) or a rollup drift (REC-02).
    const report = await runPaymentReconciliation();
    const rec02 = report.findings.find((f) => f.code === 'REC-02' && f.orderId === order.id);
    expect(rec02).toBeUndefined();
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §4 — Payments: ezonepay polling (webhook-equivalent) + signatures
// ═════════════════════════════════════════════════════════════════════════
describe('§4 payment flow review (ezonepay polling)', () => {
  async function ezpOrder() {
    const user = await mkUser();
    const product = await mkProduct(catId, 5, 92);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 92 }], {
      paymentMethod: 'ezonepay', paymentStatus: 'pending',
    });
    const cookie = `session_token=${await token(user)}`;
    return { user, product, order, cookie };
  }

  async function initiate(orderId: string, cookie: string) {
    return json(
      await ezpInitiate(req('/api/payment/ezonepay/initiate', {
        method: 'POST', cookie, body: { orderId },
      }))
    );
  }

  beforeEach(() => {
    gw.failNew = false;
    gw.detailDown = false;
    gw.usage = 0;
    gw.totalPaid = 0;
    gw.currency = '';
    gw.reference = '';
  });

  it('P-01 paid confirmation marks txn completed + order paid EXACTLY once (duplicate notification idempotent)', async () => {
    const { order, cookie } = await ezpOrder();
    const init = await initiate(order.id, cookie);
    expect(init.status).toBe(200);
    const ref = init.body.payment.reference as string;

    gw.usage = 1; gw.totalPaid = 100;
    const r1 = await refreshEzonePayTransaction(ref);
    expect(r1?.status).toBe('completed');
    expect(r1?.changed).toBe(true);

    const r2 = await refreshEzonePayTransaction(ref);
    expect(r2?.status).toBe('completed');
    expect(r2?.changed).toBe(false);

    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('paid');
    const paidLogs = await db.orderStatusLog.count({ where: { orderId: order.id, status: 'paid' } });
    expect(paidLogs).toBe(1); // exactly ONE status log even after repeated polls
    const txn = await db.paymentTransaction.findUniqueOrThrow({ where: { id: ref } });
    expect(txn.status).toBe('completed');
  });

  it('P-02 route-level status poll with a BAD token → 403 and NO state change', async () => {
    const { order, cookie } = await ezpOrder();
    const init = await initiate(order.id, cookie);
    const ref = init.body.payment.reference as string;
    gw.usage = 1; gw.totalPaid = 100;

    const bad = await json(
      await ezpStatus(req(`/api/payment/ezonepay/status/${ref}?t=deadbeef`), {
        params: Promise.resolve({ ref }),
      })
    );
    expect(bad.status).toBe(403);

    const txn = await db.paymentTransaction.findUniqueOrThrow({ where: { id: ref } });
    expect(txn.status).not.toBe('completed');
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('pending');

    const config = getEzonePayConfig('mock');
    const goodToken = computeEzonePayToken(config, ref);
    const good = await json(
      await ezpStatus(req(`/api/payment/ezonepay/status/${ref}?t=${goodToken}`), {
        params: Promise.resolve({ ref }),
      })
    );
    expect(good.status).toBe(200);
    expect(good.body.paid).toBe(true);
  });

  it('P-03 a gateway amount BELOW the recorded amount must NOT confirm the payment', async () => {
    const { order, cookie } = await ezpOrder();
    const init = await initiate(order.id, cookie);
    const ref = init.body.payment.reference as string;
    const txnAmount = Number(init.body.payment.amount);
    expect(txnAmount).toBe(100);

    gw.usage = 1;
    gw.totalPaid = 1; // customer paid 1.00 of a 100.00 link

    const r = await refreshEzonePayTransaction(ref);
    expect(r?.paid).toBe(false); // must NOT be treated as paid
    const txn = await db.paymentTransaction.findUniqueOrThrow({ where: { id: ref } });
    expect(txn.status).not.toBe('completed');
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('pending');
  });

  it('P-04 expired unpaid txn flips to failed; a LATE paid notification revives it with ONE effect', async () => {
    const { order, cookie } = await ezpOrder();
    const init = await initiate(order.id, cookie);
    const ref = init.body.payment.reference as string;

    // Force expiry.
    await db.paymentTransaction.update({ where: { id: ref }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const r1 = await refreshEzonePayTransaction(ref);
    expect(r1?.status).toBe('failed');

    // Late confirmation arrives.
    gw.usage = 1; gw.totalPaid = 100;
    const r2 = await refreshEzonePayTransaction(ref);
    expect(r2?.status).toBe('completed');
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('paid');
    const paidLogs = await db.orderStatusLog.count({ where: { orderId: order.id, status: 'paid' } });
    expect(paidLogs).toBe(1);
  });

  it('P-05 gateway outage → NO fake success (fail-closed); recovery → correct single completion', async () => {
    const { order, cookie } = await ezpOrder();
    const init = await initiate(order.id, cookie);
    const ref = init.body.payment.reference as string;

    gw.detailDown = true;
    const r1 = await refreshEzonePayTransaction(ref);
    expect(r1?.paid).toBe(false);
    const mid = await db.paymentTransaction.findUniqueOrThrow({ where: { id: ref } });
    expect(mid.status).not.toBe('completed'); // never simulated

    gw.detailDown = false;
    gw.usage = 1; gw.totalPaid = 100;
    const r2 = await refreshEzonePayTransaction(ref);
    expect(r2?.status).toBe('completed');
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('paid');
    const paidLogs = await db.orderStatusLog.count({ where: { orderId: order.id, status: 'paid' } });
    expect(paidLogs).toBe(1);
  });

  it('P-06 initiate retry while the gateway is down → explicit failed txn (no order refund loops); retry works after recovery', async () => {
    const { order, cookie } = await ezpOrder();
    gw.failNew = true;
    const down = await initiate(order.id, cookie);
    expect(down.status).toBe(502); // explicit failure surfaced

    const txns = await db.paymentTransaction.findMany({ where: { orderId: order.id } });
    expect(txns).toHaveLength(1);
    expect(txns[0].status).toBe('failed');

    gw.failNew = false;
    const ok = await initiate(order.id, cookie);
    expect(ok.status).toBe(200);
  });

  it('P-07 re-initiating while a PROCESSING link exists must NOT create a second parallel payment link', async () => {
    const { order, cookie } = await ezpOrder();
    const first = await initiate(order.id, cookie);
    expect(first.status).toBe(200);

    const second = await initiate(order.id, cookie);
    // One active payment session per order — a retry must reuse/reject,
    // never open a second collectable link for the same money.
    expect([400, 409]).toContain(second.status);

    const active = await db.paymentTransaction.findMany({
      where: { orderId: order.id, status: { in: ['pending', 'processing'] } },
    });
    expect(active.length).toBeLessThanOrEqual(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §5 — Inventory & returns
// ═════════════════════════════════════════════════════════════════════════
describe('§5 inventory & returns review', () => {
  function orderBody(productId: string) {
    return {
      items: [{ productId, quantity: 1 }],
      paymentMethod: 'cod',
      address: { fullName: 't', phone: '0910000000', city: 'طرابلس', streetAddress: 's' },
    };
  }

  it('I-01 CONCURRENT orders for the LAST unit: exactly one wins and reservedStock never exceeds stock', async () => {
    let violations = 0;
    const seen: string[] = [];
    for (let round = 0; round < 15; round++) {
      const product = await mkProduct(catId, 1);
      const u1 = await mkUser();
      const u2 = await mkUser();
      const c1 = `session_token=${await token(u1)}`;
      const c2 = `session_token=${await token(u2)}`;

      const [a, b] = await Promise.all([
        createOrder(req('/api/orders', { method: 'POST', cookie: c1, body: orderBody(product.id) })),
        createOrder(req('/api/orders', { method: 'POST', cookie: c2, body: orderBody(product.id) })),
      ]);
      const statuses = [a.status, b.status].sort().join(',');
      seen.push(statuses);

      const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
      if (!(p.reservedStock <= p.stock) || statuses !== '201,400') {
        violations++;
      }
    }
    expect(`violations=${violations} outcomes=${[...new Set(seen)].join('|')}`).toBe('violations=0 outcomes=201,400');
  }, 60_000);

  it('I-02 sequential oversell is blocked (stale availability re-validated)', async () => {
    const product = await mkProduct(catId, 1);
    const u1 = await mkUser();
    const u2 = await mkUser();
    const first = await json(await createOrder(req('/api/orders', { method: 'POST', cookie: `session_token=${await token(u1)}`, body: orderBody(product.id) })));
    expect(first.status).toBe(201);
    const second = await json(await createOrder(req('/api/orders', { method: 'POST', cookie: `session_token=${await token(u2)}`, body: orderBody(product.id) })));
    expect(second.status).toBe(400);
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.reservedStock).toBe(1);
  });

  it('I-03 delivery deducts stock+reservation atomically with an `out` movement', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 2 }]);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 2 } });

    const res = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'delivered' } }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(200);
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.stock).toBe(3);
    expect(p.reservedStock).toBe(0);
    const outs = await db.inventoryMovement.findMany({ where: { productId: product.id, type: 'out' } });
    expect(outs).toHaveLength(1);
    expect(outs[0].quantity).toBe(2);
    expect(outs[0].reference).toBe(order.orderNumber);
  });

  it('I-04 delivery WITHOUT the reservation → 409 and FULL rollback (no partial deduction)', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 2 }]);
    // reservation missing (inconsistent state)

    const res = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'delivered' } }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(409);
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.stock).toBe(5);
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('pending'); // nothing half-applied
    const outs = await db.inventoryMovement.count({ where: { productId: product.id, type: 'out' } });
    expect(outs).toBe(0);
  });

  it('I-05 shipment returned via webhook: order cancellation MUST release the reserved stock exactly once', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 4);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 2 }]);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 2 } });

    const carrier = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل يدوي', nameEn: 'Manual Carrier', code: uniq('carrier'), isIntegrated: false },
    });
    await db.shipment.create({
      data: {
        orderId: order.id, carrierId: carrier.id, trackingNumber: uniq('TRK'),
        status: 'in_transit', shippingCost: 5, codAmount: 0,
      },
    });
    const shipment = await db.shipment.findFirstOrThrow({ where: { orderId: order.id } });

    const res = await json(
      await shippingWebhook(req('/api/shipping/webhook', {
        method: 'POST',
        body: {
          carrierCode: carrier.code,
          trackingNumber: shipment.trackingNumber,
          status: 'returned',
        },
      }))
    );
    expect(res.status).toBe(200);

    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('cancelled');
    // The reserved stock must be released (once) when the goods come back.
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.reservedStock).toBe(0);
    const releases = await db.inventoryMovement.count({ where: { productId: product.id, type: 'release' } });
    expect(releases).toBe(1);
  });

  it('I-06 shipping webhook signatures: bad signature on an INTEGRATED carrier → 401 (unsigned non-integrated reachability documented below)', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 2);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }]);
    const carrier = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل متكامل', nameEn: 'Integrated', code: uniq('carrier'), isIntegrated: true, apiSecret: 'sec-' + uniq('k') },
    });
    const shipment = await db.shipment.create({
      data: { orderId: order.id, carrierId: carrier.id, trackingNumber: uniq('TRK'), status: 'created', shippingCost: 5, codAmount: 0 },
    });

    const bad = await json(
      await shippingWebhook(req('/api/shipping/webhook', {
        method: 'POST',
        headers: { 'X-Carrier-Code': carrier.code, 'X-Carrier-Signature': 'deadbeef' },
        body: { trackingNumber: shipment.trackingNumber, status: 'in_transit' },
      }))
    );
    expect(bad.status).toBe(401); // wrong signature rejected
    const s = await db.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(s.status).toBe('created'); // no effect

    // R-I3 (documented risk): a NON-integrated carrier accepts unsigned webhooks.
    const manual = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل غير متكامل', nameEn: 'Manual', code: uniq('carrier'), isIntegrated: false },
    });
    const order2 = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }]);
    const shipment2 = await db.shipment.create({
      data: { orderId: order2.id, carrierId: manual.id, trackingNumber: uniq('TRK'), status: 'created', shippingCost: 5, codAmount: 0 },
    });
    const unsigned = await json(
      await shippingWebhook(req('/api/shipping/webhook', {
        method: 'POST',
        body: { carrierCode: manual.code, trackingNumber: shipment2.trackingNumber, status: 'in_transit' },
      }))
    );
    expect(unsigned.status).toBe(200); // current behavior — documents the unsigned reachability
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §6 — Composite operations & cross-checks
// ═════════════════════════════════════════════════════════════════════════
describe('§6 composite review', () => {
  it('C-01 admin cancellation of a wallet-paid pending order MUST refund the wallet (same as the customer path)', async () => {
    const user = await mkUser('customer', { walletBalance: 0 });
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }], { paymentMethod: 'wallet' });
    await mkWalletPayment(order.id, user.id, 70);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 1 } });

    const res = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'cancelled' } }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(200);

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u.walletBalance)).toBe(70); // customer money returned
    const wl = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund', reference: order.orderNumber } });
    expect(wl).toHaveLength(1);
    expect(Number(wl[0].amount)).toBe(70);
    const txn = await db.paymentTransaction.findFirstOrThrow({ where: { orderId: order.id } });
    expect(txn.status).toBe('refunded');
  });

  it('C-02 COD delivered via webhook: the order must be paid (no REC-05 for a healthy delivery)', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 3);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }], { paymentMethod: 'cod', paymentStatus: 'pending' });
    const carrier = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل كاش', nameEn: 'COD Carrier', code: uniq('carrier'), isIntegrated: false },
    });
    const shipment = await db.shipment.create({
      data: { orderId: order.id, carrierId: carrier.id, trackingNumber: uniq('TRK'), status: 'in_transit', shippingCost: 5, codAmount: Number(order.total) },
    });

    const res = await json(
      await shippingWebhook(req('/api/shipping/webhook', {
        method: 'POST',
        body: { carrierCode: carrier.code, trackingNumber: shipment.trackingNumber, status: 'delivered', codCollected: true },
      }))
    );
    expect(res.status).toBe(200);

    const s = await db.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(s.codCollected).toBe(true); // cash was collected...
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('delivered');
    expect(o.paymentStatus).toBe('paid'); // ...so the order must be PAID

    // and the reconciliation must NOT flag this healthy delivery.
    const report = await runPaymentReconciliation();
    const rec05 = report.findings.find((f) => f.code === 'REC-05' && f.orderId === order.id);
    expect(rec05).toBeUndefined();
    const rec10 = report.findings.find((f) => f.code === 'REC-10' && f.orderId === order.id);
    expect(rec10).toBeUndefined();
  });

  it('C-03 mid-transaction failure during order creation rolls back EVERYTHING (order/reservation/coupon)', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 2);

    const coupon = await db.coupon.create({
      data: {
        code: uniq('REV'), type: 'fixed', value: 5, usageLimit: 1, usageCount: 0,
        isActive: true, startsAt: new Date(Date.now() - 86400000), expiresAt: new Date(Date.now() + 86400000),
      },
    });

    // Deterministic mid-transaction failure (F-6 round): with counting-free
    // order numbers the old "occupy the next number" sabotage no longer
    // applies. The failure is now injected INSIDE the transaction through the
    // shared coupon-claim machine: the REAL claim executes (a write lands in
    // the transaction) and THEN the machine throws — everything the
    // transaction did before the throw MUST roll back completely.
    const realClaim = orderSideEffects.claimCouponForOrder;
    const claimSpy = vi
      .spyOn(orderSideEffects, 'claimCouponForOrder')
      .mockImplementationOnce(async (tx: Parameters<typeof realClaim>[0], couponId: string) => {
        await realClaim(tx, couponId); // the real write lands inside the tx
        throw new Error('boom-mid-transaction'); // ...then the tx dies mid-flight
      });

    const before = await db.order.count({ where: { userId: user.id } });
    const res = await json(
      await createOrder(req('/api/orders', {
        method: 'POST', cookie: `session_token=${await token(user)}`,
        body: {
          items: [{ productId: product.id, quantity: 1 }],
          paymentMethod: 'cod',
          couponCode: coupon.code,
          address: { fullName: 't', phone: '0910000000', city: 'طرابلس', streetAddress: 's' },
        },
      }))
    );
    expect(res.status).toBeGreaterThanOrEqual(400); // the sabotaged creation fails

    // FULL rollback: nothing partial survived.
    expect(await db.order.count({ where: { userId: user.id } })).toBe(before);
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.reservedStock).toBe(0); // reservation rolled back
    const freshCoupon = await db.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(freshCoupon.usageCount).toBe(0); // coupon NOT consumed

    // Retry after the failure succeeds and applies effects once.
    claimSpy.mockRestore();
    const retry = await json(
      await createOrder(req('/api/orders', {
        method: 'POST', cookie: `session_token=${await token(user)}`,
        body: {
          items: [{ productId: product.id, quantity: 1 }],
          paymentMethod: 'cod',
          couponCode: coupon.code,
          address: { fullName: 't', phone: '0910000000', city: 'طرابلس', streetAddress: 's' },
        },
      }))
    );
    expect(retry.status).toBe(201);
    const p2 = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p2.reservedStock).toBe(1);
    const couponAfter = await db.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(couponAfter.usageCount).toBe(1);
  });

  it('C-04 reconciliation detector: an over-refund is flagged REC-01 (error)', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 2);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }], { paymentStatus: 'pending' });
    // Directly forge an over-refund (no payments at all) — the detector must catch it.
    await db.refund.create({
      data: {
        orderId: order.id, amount: 50, currency: 'LYD', method: 'cash',
        kind: 'full', status: 'completed', reason: 'قيد مُلفق للاختبار', initiatedBy: 'test',
      },
    });
    const report = await runPaymentReconciliation();
    const rec01 = report.findings.find((f) => f.code === 'REC-01' && f.orderId === order.id);
    expect(rec01).toBeDefined();
    expect(rec01?.severity).toBe('error');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §2b — F-2 round: ledger identity guards
// ═════════════════════════════════════════════════════════════════════════
describe('§2b ledger identity guards (F-2 round)', () => {
  it('L-10 code/type are IMMUTABLE once POSTED entries reference the account; renames and fresh-account changes stay allowed', async () => {
    const { cash, revenue } = await mkLedgerAccounts();
    const created = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie, body: journalDraft(cash.id, revenue.id, 25, 'قيد حماية الهوية'),
      }))
    );
    expect(created.status).toBe(201);
    const posted = await json(
      await journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: created.body.id, status: 'posted' } }))
    );
    expect(posted.status).toBe(200);

    // code/type changes on the posted-referenced account → 400, no effect.
    const typeChange = await json(
      await ledgerAcctPatch(req('/api/admin/financial/ledger', { method: 'PATCH', cookie: adminCookie, body: { id: cash.id, type: 'liability' } }))
    );
    expect(typeChange.status).toBe(400);
    const codeChange = await json(
      await ledgerAcctPatch(req('/api/admin/financial/ledger', { method: 'PATCH', cookie: adminCookie, body: { id: cash.id, code: '9999' } }))
    );
    expect(codeChange.status).toBe(400);
    const untouched = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    expect(untouched.type).toBe('asset');
    expect(untouched.code).toBe(cash.code);

    // Display renames remain allowed on a posted account.
    const rename = await json(
      await ledgerAcctPatch(req('/api/admin/financial/ledger', { method: 'PATCH', cookie: adminCookie, body: { id: cash.id, nameAr: 'نقد معدل' } }))
    );
    expect(rename.status).toBe(200);

    // A fresh account with NO posted lines may still change its identity.
    const fresh = await json(
      await ledgerAcctPost(req('/api/admin/financial/ledger', {
        method: 'POST', cookie: adminCookie,
        body: { code: uniq('77'), nameAr: 'حساب حر', nameEn: 'Free', type: 'asset', category: 'current_asset' },
      }))
    );
    expect(fresh.status).toBe(201);
    const morph = await json(
      await ledgerAcctPatch(req('/api/admin/financial/ledger', { method: 'PATCH', cookie: adminCookie, body: { id: fresh.body.id, type: 'expense' } }))
    );
    expect(morph.status).toBe(200);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §3b — F-3/F-8 round: unified cancellation-refund machine
// ═════════════════════════════════════════════════════════════════════════
describe('§3b cancellation-refund unification (F-3/F-8 round)', () => {
  async function cancellableWalletOrder() {
    const user = await mkUser('customer', { walletBalance: 0 });
    const product = await mkProduct(catId, 5, 100);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 100 }], {
      status: 'pending', paymentMethod: 'wallet', paymentStatus: 'paid',
    });
    await mkWalletPayment(order.id, user.id, 100);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 1 } });
    return { user, product, order };
  }

  it('W-07 CUSTOMER cancellation of a wallet-paid order writes the FORMAL Refund row + audit + leaves reconciliation clean', async () => {
    const { user, order } = await cancellableWalletOrder();
    const res = await json(
      await customerCancel(
        req(`/api/orders/${order.id}/cancel`, {
          method: 'POST', cookie: `session_token=${await token(user)}`, body: { reason: 'استرداد إلغاء العميل' },
        }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(200);
    expect(res.body.refundedWallet).toBe(100);

    // The formal refund entity (F-3): one row, actual amount, wallet method.
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(100);
    expect(refunds[0].method).toBe('wallet');
    expect(refunds[0].kind).toBe('full');

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(100);

    // Requirement 7: the audit record inside the same transaction.
    const audits = await db.auditLog.findMany({ where: { action: 'REFUND_ORDER', entityId: order.id } });
    expect(audits.length).toBeGreaterThanOrEqual(1);

    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('cancelled');
    expect(o.paymentStatus).toBe('refunded');
    expect(Number(o.refundAmount)).toBe(100);

    // The unified trail must NOT look like a legacy/pre-entity refund.
    const report = await runPaymentReconciliation();
    for (const code of ['REC-01', 'REC-02', 'REC-03', 'REC-04', 'REC-07']) {
      expect(report.findings.find((f) => f.code === code && f.orderId === order.id), code).toBeUndefined();
    }
  });

  it('W-08 CONCURRENT customer + admin cancellation of the same wallet-paid order: ONE winner, wallet credited ONCE, ONE Refund row', async () => {
    const { user, order } = await cancellableWalletOrder();
    const [customer, admin] = await Promise.all([
      customerCancel(
        req(`/api/orders/${order.id}/cancel`, {
          method: 'POST', cookie: `session_token=${await token(user)}`, body: { reason: 'سباق العميل' },
        }),
        { params: Promise.resolve({ id: order.id }) }
      ),
      adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, {
          method: 'PATCH', cookie: adminCookie, body: { status: 'cancelled', refundReason: 'سباق الإدارة' },
        }),
        { params: Promise.resolve({ id: order.id }) }
      ),
    ]);
    const statuses = [customer.status, admin.status].sort();
    expect(statuses).toEqual([200, 409]); // no double refund, no lost refund

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(100); // credited EXACTLY once
    const wl = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(wl).toHaveLength(1);
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('cancelled');
    expect(o.paymentStatus).toBe('refunded');
    expect(Number(o.refundAmount)).toBe(100);
  });

  it('W-09 the dedicated refund route writes its AuditLog inside the transaction', async () => {
    const user = await mkUser('customer', { walletBalance: 0 });
    const product = await mkProduct(catId, 5, 100);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 100 }], {
      status: 'delivered', paymentMethod: 'wallet', paymentStatus: 'paid',
    });
    await mkWalletPayment(order.id, user.id, 100);
    const auditsBefore = await db.auditLog.count({ where: { action: 'REFUND_ORDER', entityId: order.id } });
    const res = await json(
      await refundPost(
        req(`/api/admin/orders/${order.id}/refund`, { method: 'POST', cookie: adminCookie, body: { amount: 40, reason: 'استرداد بتدقيق' } }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(200);
    const auditsAfter = await db.auditLog.count({ where: { action: 'REFUND_ORDER', entityId: order.id } });
    expect(auditsAfter - auditsBefore).toBe(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §4b — F-4/F-5 round: payment evidence guards
// ═════════════════════════════════════════════════════════════════════════
describe('§4b payment evidence guards (F-4/F-5 round)', () => {
  async function ezpOrder2() {
    const user = await mkUser();
    const product = await mkProduct(catId, 5, 92);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 92 }], {
      paymentMethod: 'ezonepay', paymentStatus: 'pending',
    });
    const cookie = `session_token=${await token(user)}`;
    return { user, product, order, cookie };
  }
  const initiate2 = async (orderId: string, cookie: string) =>
    json(await ezpInitiate(req('/api/payment/ezonepay/initiate', { method: 'POST', cookie, body: { orderId } })));

  beforeEach(() => {
    gw.failNew = false; gw.detailDown = false; gw.usage = 0; gw.totalPaid = 0; gw.currency = ''; gw.reference = '';
  });

  it('P-03b a gateway CURRENCY conflicting with the recorded currency must NOT confirm the payment', async () => {
    const { order, cookie } = await ezpOrder2();
    const init = await initiate2(order.id, cookie);
    expect(init.status).toBe(200);
    const ref = init.body.payment.reference as string;

    gw.usage = 1; gw.totalPaid = 100; gw.currency = 'USD'; gw.reference = ref;
    const r = await refreshEzonePayTransaction(ref);
    expect(r?.paid).toBe(false); // amount covered, currency conflicts → refuse
    const txn = await db.paymentTransaction.findUniqueOrThrow({ where: { id: ref } });
    expect(txn.status).not.toBe('completed');
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('pending');
  });

  it('P-03c a gateway reference echo that does NOT match our transaction must NOT confirm the payment', async () => {
    const { order, cookie } = await ezpOrder2();
    const init = await initiate2(order.id, cookie);
    const ref = init.body.payment.reference as string;

    gw.usage = 1; gw.totalPaid = 100; gw.reference = 'SOME-OTHER-LINK-REF';
    const r = await refreshEzonePayTransaction(ref);
    expect(r?.paid).toBe(false); // the polled link is not ours → refuse
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('pending');
  });

  it('P-03d MATCHING evidence (amount + currency + reference) confirms the payment AND records the verification metadata', async () => {
    const { order, cookie } = await ezpOrder2();
    const init = await initiate2(order.id, cookie);
    const ref = init.body.payment.reference as string;

    gw.usage = 1; gw.totalPaid = 100; gw.currency = 'LYD'; gw.reference = ref;
    const r = await refreshEzonePayTransaction(ref);
    expect(r?.status).toBe('completed');
    const txn = await db.paymentTransaction.findUniqueOrThrow({ where: { id: ref } });
    expect(txn.status).toBe('completed');
    const meta = JSON.parse(txn.metadata ?? '{}') as { verification?: Record<string, unknown> };
    expect(meta.verification).toBeDefined();
    expect(meta.verification?.amountPaid).toBe(100);
    expect(meta.verification?.currencyChecked).toBe(true);
    expect(meta.verification?.referenceChecked).toBe(true);
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('paid');
  });

  it('P-08 after expiry flips the session to failed, re-initiating creates a NEW session (retry after expiry, old session never cancelled)', async () => {
    const { order, cookie } = await ezpOrder2();
    const first = await initiate2(order.id, cookie);
    expect(first.status).toBe(200);
    const ref1 = first.body.payment.reference as string;

    await db.paymentTransaction.update({ where: { id: ref1 }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const r = await refreshEzonePayTransaction(ref1);
    expect(r?.status).toBe('failed');

    const second = await initiate2(order.id, cookie);
    expect(second.status).toBe(200); // governed transition: failed → new session
    const ref2 = second.body.payment.reference as string;
    expect(ref2).not.toBe(ref1);
    const active = await db.paymentTransaction.findMany({ where: { orderId: order.id, status: { in: ['pending', 'processing'] } } });
    expect(active).toHaveLength(1); // exactly one collectable session
    const old = await db.paymentTransaction.findUniqueOrThrow({ where: { id: ref1 } });
    expect(old.status).toBe('failed'); // NOT cancelled by the new request
  });

  it('P-09 CONCURRENT initiates for the same order: exactly ONE active session is created', async () => {
    const { order, cookie } = await ezpOrder2();
    const [a, b] = await Promise.all([initiate2(order.id, cookie), initiate2(order.id, cookie)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const active = await db.paymentTransaction.findMany({ where: { orderId: order.id, status: { in: ['pending', 'processing'] } } });
    expect(active).toHaveLength(1); // never two parallel collectable links
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §5b — F-6/F-7/F-9 round: coupon CAS + guarded admin shipment path
// ═════════════════════════════════════════════════════════════════════════
describe('§5b coupon CAS + guarded admin shipment path (F-6/F-7/F-9 round)', () => {
  function orderBody2(productId: string, couponCode?: string) {
    return {
      items: [{ productId, quantity: 1 }],
      paymentMethod: 'cod',
      ...(couponCode ? { couponCode } : {}),
      address: { fullName: 't', phone: '0910000000', city: 'طرابلس', streetAddress: 's' },
    };
  }

  it('I-07 CONCURRENT checkouts with the LAST coupon slot: exactly ONE order survives, the slot is consumed once', async () => {
    const product = await mkProduct(catId, 50, 30);
    const coupon = await db.coupon.create({
      data: {
        code: uniq('RACE'), type: 'fixed', value: 5, usageLimit: 1, usageCount: 0,
        isActive: true, startsAt: new Date(Date.now() - 86400000), expiresAt: new Date(Date.now() + 86400000),
      },
    });
    const u1 = await mkUser();
    const u2 = await mkUser();
    const [a, b] = await Promise.all([
      createOrder(req('/api/orders', { method: 'POST', cookie: `session_token=${await token(u1)}`, body: orderBody2(product.id, coupon.code) })),
      createOrder(req('/api/orders', { method: 'POST', cookie: `session_token=${await token(u2)}`, body: orderBody2(product.id, coupon.code) })),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 400]);
    const fresh = await db.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(fresh.usageCount).toBe(1); // the slot burned exactly once
    const orders = await db.order.count({ where: { couponId: coupon.id } });
    expect(orders).toBe(1); // one order carries the coupon
  }, 30_000);

  it('S-01 admin shipment PATCH delivered WITH explicit collection: atomic stock deduction, order PAID, evidence audited', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 2 }], { paymentMethod: 'cod' });
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 2 } });
    const carrier = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل إداري', nameEn: 'Admin Carrier', code: uniq('carrier'), isIntegrated: false },
    });
    const shipment = await db.shipment.create({
      data: { orderId: order.id, carrierId: carrier.id, trackingNumber: uniq('TRK'), status: 'in_transit', shippingCost: 5, codAmount: Number(order.total) },
    });

    const res = await json(
      await adminShipmentPatch(req('/api/admin/shipping/shipments', {
        method: 'PATCH', cookie: adminCookie, body: { id: shipment.id, status: 'delivered', codCollected: true },
      }))
    );
    expect(res.status).toBe(200);

    // I-03 machine: stock + reservation consumed atomically (used to be FREE).
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.stock).toBe(3);
    expect(p.reservedStock).toBe(0);
    const outs = await db.inventoryMovement.count({ where: { productId: product.id, type: 'out' } });
    expect(outs).toBe(1);

    // F-9: explicit evidence → the order is paid, the shipment records it.
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('delivered');
    expect(o.paymentStatus).toBe('paid');
    const s = await db.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(s.codCollected).toBe(true);
    const audits = await db.auditLog.findMany({ where: { action: 'COD_COLLECTION_CONFIRMED', entityId: shipment.id } });
    expect(audits).toHaveLength(1);

    const report = await runPaymentReconciliation();
    expect(report.findings.find((f) => f.code === 'REC-05' && f.orderId === order.id)).toBeUndefined();
    expect(report.findings.find((f) => f.code === 'REC-10' && f.orderId === order.id)).toBeUndefined();
  });

  it('S-02 delivered WITHOUT evidence: stock deducted, order stays payment-pending + REC-10; the LATE admin confirmation pays it EXACTLY once', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 2 }], { paymentMethod: 'cod' });
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 2 } });
    const carrier = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل صامت', nameEn: 'Silent Carrier', code: uniq('carrier'), isIntegrated: false },
    });
    const shipment = await db.shipment.create({
      data: { orderId: order.id, carrierId: carrier.id, trackingNumber: uniq('TRK'), status: 'in_transit', shippingCost: 5, codAmount: Number(order.total) },
    });

    // Delivered WITHOUT explicit collection evidence.
    const res = await json(
      await adminShipmentPatch(req('/api/admin/shipping/shipments', {
        method: 'PATCH', cookie: adminCookie, body: { id: shipment.id, status: 'delivered' },
      }))
    );
    expect(res.status).toBe(200);
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.stock).toBe(3); // delivery still deducts stock
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('delivered');
    expect(o.paymentStatus).toBe('pending'); // delivered alone NEVER pays
    const s = await db.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(s.codCollected).toBe(false); // no inference from codAmount

    let report = await runPaymentReconciliation();
    expect(report.findings.find((f) => f.code === 'REC-10' && f.orderId === order.id)).toBeDefined();
    expect(report.findings.find((f) => f.code === 'REC-05' && f.orderId === order.id)).toBeUndefined();

    // LATE confirmation via the admin orders path.
    const confirm = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'delivered', codCollected: true } }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(confirm.status).toBe(200);
    const paid = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(paid.paymentStatus).toBe('paid');
    const paidLogs = await db.orderStatusLog.count({ where: { orderId: order.id, status: 'paid' } });
    expect(paidLogs).toBe(1); // exactly ONE paid transition ever
    const s2 = await db.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(s2.codCollected).toBe(true);

    report = await runPaymentReconciliation();
    expect(report.findings.find((f) => f.code === 'REC-10' && f.orderId === order.id)).toBeUndefined();
    expect(report.findings.find((f) => f.code === 'REC-05' && f.orderId === order.id)).toBeUndefined();
  });

  it('S-03 admin shipment PATCH returned (undelivered wallet-paid order): the FULL guarded chain + the unified refund machine run', async () => {
    const user = await mkUser('customer', { walletBalance: 0 });
    const product = await mkProduct(catId, 4, 100);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 100 }], {
      status: 'pending', paymentMethod: 'wallet', paymentStatus: 'paid',
    });
    await mkWalletPayment(order.id, user.id, 100);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 1 } });
    const carrier = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل مرتجع', nameEn: 'Return Carrier', code: uniq('carrier'), isIntegrated: false },
    });
    const shipment = await db.shipment.create({
      data: { orderId: order.id, carrierId: carrier.id, trackingNumber: uniq('TRK'), status: 'in_transit', shippingCost: 5, codAmount: 0 },
    });

    const res = await json(
      await adminShipmentPatch(req('/api/admin/shipping/shipments', {
        method: 'PATCH', cookie: adminCookie, body: { id: shipment.id, status: 'returned' },
      }))
    );
    expect(res.status).toBe(200);

    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('cancelled');
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.reservedStock).toBe(0); // released exactly once
    const releases = await db.inventoryMovement.count({ where: { productId: product.id, type: 'release' } });
    expect(releases).toBe(1);

    // F-3/F-8: wallet money returned WITH the formal Refund row.
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(100);
    const wl = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(wl).toHaveLength(1);
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(100);
    expect(o.paymentStatus).toBe('refunded');
    expect(Number(o.refundAmount)).toBe(100);

    const report = await runPaymentReconciliation();
    for (const code of ['REC-01', 'REC-02', 'REC-04', 'REC-07']) {
      expect(report.findings.find((f) => f.code === code && f.orderId === order.id), code).toBeUndefined();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §6b — F-9 round: webhook COD evidence (delivered alone never pays)
// ═════════════════════════════════════════════════════════════════════════
describe('§6b webhook COD evidence (F-9 round)', () => {
  it('C-02b webhook delivered WITHOUT codCollected: order stays pending + REC-10; the LATE webhook confirmation pays it EXACTLY once', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 3);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }], { paymentMethod: 'cod', paymentStatus: 'pending' });
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 1 } });
    const carrier = await db.shippingCarrier.create({
      data: { nameAr: 'ناقل تأخير', nameEn: 'Late Carrier', code: uniq('carrier'), isIntegrated: false },
    });
    const shipment = await db.shipment.create({
      data: { orderId: order.id, carrierId: carrier.id, trackingNumber: uniq('TRK'), status: 'in_transit', shippingCost: 5, codAmount: Number(order.total) },
    });

    // 1) Delivered event WITHOUT explicit collection evidence.
    const first = await json(
      await shippingWebhook(req('/api/shipping/webhook', {
        method: 'POST',
        body: { carrierCode: carrier.code, trackingNumber: shipment.trackingNumber, status: 'delivered' },
      }))
    );
    expect(first.status).toBe(200);
    let o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('delivered');
    expect(o.paymentStatus).toBe('pending'); // delivered alone NEVER pays
    let s = await db.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(s.codCollected).toBe(false); // no inference from codAmount > 0

    let report = await runPaymentReconciliation();
    expect(report.findings.find((f) => f.code === 'REC-10' && f.orderId === order.id)).toBeDefined();
    expect(report.findings.find((f) => f.code === 'REC-05' && f.orderId === order.id)).toBeUndefined();

    // 2) LATE explicit confirmation event (end-of-day settlement re-send).
    const second = await json(
      await shippingWebhook(req('/api/shipping/webhook', {
        method: 'POST',
        body: { carrierCode: carrier.code, trackingNumber: shipment.trackingNumber, status: 'delivered', codCollected: true },
      }))
    );
    expect(second.status).toBe(200);
    o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.paymentStatus).toBe('paid'); // paid exactly once
    const paidLogs = await db.orderStatusLog.count({ where: { orderId: order.id, status: 'paid' } });
    expect(paidLogs).toBe(1);
    s = await db.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
    expect(s.codCollected).toBe(true);
    const audits = await db.auditLog.findMany({ where: { action: 'COD_COLLECTION_CONFIRMED', entityId: shipment.id } });
    expect(audits).toHaveLength(1);

    report = await runPaymentReconciliation();
    expect(report.findings.find((f) => f.code === 'REC-10' && f.orderId === order.id)).toBeUndefined();
    expect(report.findings.find((f) => f.code === 'REC-05' && f.orderId === order.id)).toBeUndefined();
  });
});
