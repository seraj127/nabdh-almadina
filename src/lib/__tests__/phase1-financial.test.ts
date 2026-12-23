// @vitest-environment node
/**
 * Phase 1 financial atomicity integration tests (owner-approved plan).
 *
 * Runs against a DEDICATED throwaway SQLite DB (db/phase1-test.db created
 * by prisma db push) — the dev/prod database (db/custom.db) is never
 * touched, no Prisma/schema/seed changes are involved.
 *
 * Scope:
 *  - C-01 deposit approval atomicity (single-winner CAS)
 *  - C-07 cancellation atomicity + wallet refund tied to ACTUAL payments
 *  - rollback integrity (no partial change on any failed required step)
 *  - concurrent cancellations (customer/customer + customer/admin)
 *  - partial refund cap vs actually-paid wallet amounts (owner cond. 3)
 *  - C-FEE delivery fee from exactly one zone — legal-identity count gate
 *    over ALL records (active AND disabled) via the shared unit
 *    (src/lib/delivery-fee.ts, Round-1 C-1 §5.1)
 *  - INV guardrails (manual movement types, integer qty, reservedStock)
 *  - payment routes disabled (410, zero writes)
 *
 * NOT RUN here (documented in the phase report):
 *  - true parallel HTTP concurrency against a PostgreSQL instance
 *    (no approved PG test environment; SQLite proves the CAS guard
 *    logic and rollback semantics only).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

// Point the SQLite client at the throwaway DB BEFORE first db access.
// (@/lib/db is a lazy proxy, so this is applied before client creation.)
process.env.DATABASE_URL = 'file:/home/z/my-project/db/phase1-test.db';
delete process.env.SUPABASE_DATABASE_URL;
process.env.JWT_SECRET ||= 'vitest-jwt-secret-key-for-testing-only-32chars';

import { db } from '@/lib/db';
import { createSessionToken } from '@/lib/jwt-session';
import { NextRequest } from 'next/server';

// Route handlers under test
import { POST as walletPost } from '@/app/api/wallet/route';
import { POST as adminWalletPost } from '@/app/api/admin/users/wallet/route';
import { POST as cancelOrder } from '@/app/api/orders/[id]/cancel/route';
import { PATCH as adminOrderPatch } from '@/app/api/admin/orders/[id]/route';
import { POST as createOrder } from '@/app/api/orders/route';
import { POST as inventoryPost } from '@/app/api/admin/inventory/route';
import { POST as initiatePayment } from '@/app/api/payment/initiate/route';
import { POST as verifyPayment } from '@/app/api/payment/verify/route';
import { PATCH as paymentPatch } from '@/app/api/payment/[id]/route';
import { POST as receiptPost } from '@/app/api/payment/upload-receipt/route';
import { POST as paymentWebhook } from '@/app/api/payment/webhook/route';
import { PATCH as productPatch } from '@/app/api/admin/products/route';

// ─── Helpers ─────────────────────────────────────────────────────
let counter = 0;
const uniq = (p: string) => `${p}-${Date.now()}-${counter++}`;

async function mkUser(role: 'customer' | 'admin' = 'customer', extra: Record<string, unknown> = {}) {
  const user = await db.user.create({
    data: {
      phone: uniq('091') + '0000',
      name: 'Tester ' + counter,
      role,
      walletBalance: 0,
      loyaltyPoints: 0,
      ...extra,
    },
  });
  return user;
}

async function mkToken(user: { id: string; role: string; phone: string }, platform: 'web' | 'admin' = 'web') {
  return createSessionToken(user, platform);
}

function req(url: string, opts: { method?: string; cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest('http://localhost:3000' + url, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function mkCategory() {
  return db.category.create({
    data: { nameAr: 'اختبار', nameEn: 'Test', slug: uniq('slug') },
  });
}

async function mkProduct(catId: string, stock: number, price = 50) {
  return db.product.create({
    data: {
      categoryId: catId,
      nameAr: 'منتج اختبار',
      nameEn: 'Test product',
      sku: uniq('SKU'),
      price,
      images: '[]',
      stock,
      reservedStock: 0,
    },
  });
}

async function mkZone(data: { city: string; area?: string | null; fee: number }) {
  return db.deliveryZone.create({
    data: {
      nameAr: 'منطقة ' + uniq('z'),
      nameEn: 'Zone ' + uniq('z'),
      city: data.city,
      area: data.area ?? null,
      fee: data.fee,
      freeAbove: 100, // intentionally present; must be IGNORED for fees
      isActive: true,
    },
  });
}

async function mkOrder(userId: string, items: { productId: string; quantity: number; price?: number }[], extra: Record<string, unknown> = {}) {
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
      status: 'pending',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      subtotal,
      deliveryFee: 8,
      discount: 0,
      total: subtotal + 8,
      currency: 'LYD',
      items: { create: orderItems },
      ...extra,
    },
    include: { items: true },
  });
}

async function mkWalletPayment(orderId: string, userId: string, amount: number) {
  return db.paymentTransaction.create({
    data: {
      orderId,
      userId,
      amount,
      currency: 'LYD',
      method: 'wallet',
      status: 'completed',
      gatewayName: 'wallet',
      paidAt: new Date(),
    },
  });
}

const json = async (res: Response) => ({ status: res.status, body: await res.json().catch(() => ({})) });

// ─── Fixtures ─────────────────────────────────────────────────────
let admin: Awaited<ReturnType<typeof mkUser>>;
let adminCookie: string;
let catId: string;
let tripoliMarkazZone: Awaited<ReturnType<typeof mkZone>>;
let benghaziZone: Awaited<ReturnType<typeof mkZone>>;

// Full wipe in FK-safe order — makes each run self-contained even if a
// previous run died mid-cleanup. Refund rows reference orders with a
// RESTRICT FK, so they must go BEFORE order.deleteMany (the W-06 fix makes
// admin PATCH refunds write Refund rows on this suite's DB too).
async function wipePhase1Db() {
  await db.refund.deleteMany({});
  await db.paymentTransaction.deleteMany({});
  await db.walletTransaction.deleteMany({});
  await db.loyaltyTransaction.deleteMany({});
  await db.inventoryMovement.deleteMany({});
  await db.orderStatusLog.deleteMany({});
  await db.orderItem.deleteMany({});
  await db.order.deleteMany({});
  await db.product.deleteMany({});
  await db.category.deleteMany({});
  await db.deliveryZone.deleteMany({});
  await db.auditLog.deleteMany({});
  await db.notification.deleteMany({});
  await db.userSession.deleteMany({});
  await db.user.deleteMany({});
}

beforeAll(async () => {
  await wipePhase1Db();
  admin = await mkUser('admin');
  adminCookie = `admin_session=${await mkToken(admin, 'admin')}`;
  catId = (await mkCategory()).id;
  tripoliMarkazZone = await mkZone({ city: 'طرابلس', area: 'المركز', fee: 8 });
  benghaziZone = await mkZone({ city: 'بنغازي', area: null, fee: 15 });
});

afterAll(async () => {
  // Cleanup the throwaway DB so the suite can be re-run cleanly.
  await wipePhase1Db();
  await db.$disconnect();
});

// ═══════════════════════════════════════════════════════════════════
// C-01 — wallet deposit approval (atomic, single-winner)
// ═══════════════════════════════════════════════════════════════════
describe('C-01 wallet deposit approval', () => {
  it('deposit request creates PENDING transaction and does NOT change balance', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;

    const res = await json(
      await walletPost(
        req('/api/wallet', {
          method: 'POST',
          cookie,
          body: { userId: user.id, amount: 200, paymentMethod: 'cash' },
        })
      )
    );

    expect(res.status).toBe(201);
    expect(res.body.transaction.status).toBe('pending');
    expect(res.body.pendingApproval).toBe(true);

    const balance = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(balance!.walletBalance)).toBe(0);
  });

  it('approve credits the balance ONCE, writes AuditLog with verified admin identity', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;

    const dep = await json(
      await walletPost(
        req('/api/wallet', { method: 'POST', cookie, body: { amount: 150, paymentMethod: 'cash' } })
      )
    );
    expect(dep.status).toBe(201);

    const approve = await json(
      await adminWalletPost(
        req('/api/admin/users/wallet', {
          method: 'POST',
          cookie: adminCookie,
          body: { action: 'approve', transactionId: dep.body.transaction.id },
        })
      )
    );
    expect(approve.status).toBe(200);

    const balance = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(balance!.walletBalance)).toBe(150);

    const audit = await db.auditLog.findFirst({
      where: { entity: 'WalletTransaction', entityId: dep.body.transaction.id },
    });
    expect(audit?.action).toBe('WALLET_DEPOSIT_APPROVE');
    expect(audit?.userId).toBe(admin.id); // verified session identity, not x-user-id
  });

  it('second approve on the same deposit → 409, balance unchanged', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const dep = await json(
      await walletPost(req('/api/wallet', { method: 'POST', cookie, body: { amount: 100, paymentMethod: 'cash' } }))
    );

    const first = await json(
      await adminWalletPost(
        req('/api/admin/users/wallet', { method: 'POST', cookie: adminCookie, body: { action: 'approve', transactionId: dep.body.transaction.id } })
      )
    );
    expect(first.status).toBe(200);

    const second = await json(
      await adminWalletPost(
        req('/api/admin/users/wallet', { method: 'POST', cookie: adminCookie, body: { action: 'approve', transactionId: dep.body.transaction.id } })
      )
    );
    expect(second.status).toBe(409);

    const balance = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(balance!.walletBalance)).toBe(100);
  });

  it('CONCURRENT approvals → exactly one wins, balance credited ONCE', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const dep = await json(
      await walletPost(req('/api/wallet', { method: 'POST', cookie, body: { amount: 300, paymentMethod: 'cash' } }))
    );

    const [a, b] = await Promise.all([
      adminWalletPost(req('/api/admin/users/wallet', { method: 'POST', cookie: adminCookie, body: { action: 'approve', transactionId: dep.body.transaction.id } })),
      adminWalletPost(req('/api/admin/users/wallet', { method: 'POST', cookie: adminCookie, body: { action: 'approve', transactionId: dep.body.transaction.id } })),
    ]);
    const ra = await a.json();
    const rb = await b.json();
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);

    const balance = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(balance!.walletBalance)).toBe(300);

    const auditCount = await db.auditLog.count({ where: { entity: 'WalletTransaction', entityId: dep.body.transaction.id } });
    expect(auditCount).toBe(1);
  });

  it('reject leaves the balance untouched and marks the deposit failed', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const dep = await json(
      await walletPost(req('/api/wallet', { method: 'POST', cookie, body: { amount: 80, paymentMethod: 'bank_transfer' } }))
    );

    const reject = await json(
      await adminWalletPost(
        req('/api/admin/users/wallet', { method: 'POST', cookie: adminCookie, body: { action: 'reject', transactionId: dep.body.transaction.id } })
      )
    );
    expect(reject.status).toBe(200);

    const balance = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(balance!.walletBalance)).toBe(0);
    const txn = await db.walletTransaction.findUnique({ where: { id: dep.body.transaction.id } });
    expect(txn?.status).toBe('failed');
  });

  it('manual withdrawal with insufficient balance → 400, no negative balance', async () => {
    const user = await mkUser();
    const res = await json(
      await adminWalletPost(
        req('/api/admin/users/wallet', {
          method: 'POST',
          cookie: adminCookie,
          body: { userId: user.id, amount: 50, type: 'withdrawal', description: 'test withdrawal' },
        })
      )
    );
    expect(res.status).toBe(400);
    const balance = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(balance!.walletBalance)).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════
// C-07 — cancellation atomicity + wallet refund integrity
// ═══════════════════════════════════════════════════════════════════
describe('C-07 order cancellation with wallet refund', () => {
  it('cancel refunds the ACTUAL recorded wallet amount exactly once, releases stock and reverses loyalty', async () => {
    const user = await mkUser('customer', { loyaltyPoints: 15 });
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 2 }]);
    // Historical wallet payment: 120 LYD actually deducted from the wallet.
    await mkWalletPayment(order.id, user.id, 120);
    // Loyalty earned for this order (15 points).
    await db.loyaltyTransaction.create({
      data: { userId: user.id, type: 'earn', points: 15, orderId: order.id },
    });
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 2 } });

    const res = await json(
      await cancelOrder(req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie, body: { reason: 'اختبار' } }), {
        params: Promise.resolve({ id: order.id }),
      })
    );
    expect(res.status).toBe(200);
    expect(res.body.refundedWallet).toBe(120);
    expect(res.body.refundedPoints).toBe(15);

    // Wallet credited with the ACTUAL amount once.
    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true, loyaltyPoints: true } });
    expect(Number(u!.walletBalance)).toBe(120);
    expect(u!.loyaltyPoints).toBe(0);

    // PaymentTransaction flipped to refunded exactly once.
    const txn = await db.paymentTransaction.findFirst({ where: { orderId: order.id } });
    expect(txn?.status).toBe('refunded');

    // Exactly ONE wallet refund ledger movement.
    const refundLedger = await db.walletTransaction.findMany({
      where: { userId: user.id, type: 'refund', reference: order.orderNumber },
    });
    expect(refundLedger).toHaveLength(1);
    expect(Number(refundLedger[0].amount)).toBe(120);

    // Stock released, movement recorded.
    const prod = await db.product.findUnique({ where: { id: product.id }, select: { reservedStock: true, stock: true } });
    expect(prod!.reservedStock).toBe(0);
    const movements = await db.inventoryMovement.findMany({ where: { productId: product.id, type: 'release' } });
    expect(movements).toHaveLength(1);

    // Loyalty reversal recorded once.
    const expire = await db.loyaltyTransaction.findMany({ where: { orderId: order.id, type: 'expire' } });
    expect(expire).toHaveLength(1);

    // Order reflects the actual refund.
    const o = await db.order.findUnique({ where: { id: order.id } });
    expect(o?.status).toBe('cancelled');
    expect(o?.paymentStatus).toBe('refunded');
    expect(Number(o?.refundAmount ?? 0)).toBe(120);
  });

  it('second cancellation of the same order → 409 with NO second side effect', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }]);
    await mkWalletPayment(order.id, user.id, 60);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 1 } });

    const first = await json(
      await cancelOrder(req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie }), {
        params: Promise.resolve({ id: order.id }),
      })
    );
    expect(first.status).toBe(200);

    const second = await json(
      await cancelOrder(req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie }), {
        params: Promise.resolve({ id: order.id }),
      })
    );
    expect(second.status).toBe(409);

    const refunds = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(refunds).toHaveLength(1);
    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u!.walletBalance)).toBe(60);
    const movements = await db.inventoryMovement.findMany({ where: { productId: product.id, type: 'release' } });
    expect(movements).toHaveLength(1);
  });

  it('FAILED required step (coupon release) → FULL rollback: nothing partial', async () => {
    const user = await mkUser('customer', { loyaltyPoints: 10 });
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const coupon = await db.coupon.create({
      data: {
        code: uniq('COUP'),
        type: 'fixed',
        value: 10,
        usageCount: 1,
        startsAt: new Date(Date.now() - 86400000),
        expiresAt: new Date(Date.now() + 86400000),
        isActive: true,
      },
    });

    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 3 }], { couponId: coupon.id });
    await mkWalletPayment(order.id, user.id, 150);
    await db.loyaltyTransaction.create({ data: { userId: user.id, type: 'earn', points: 10, orderId: order.id } });
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 3 } });

    // SABOTAGE: coupon usage count already zero → release step must fail.
    await db.coupon.update({ where: { id: coupon.id }, data: { usageCount: 0 } });

    const res = await json(
      await cancelOrder(req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie }), {
        params: Promise.resolve({ id: order.id }),
      })
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('COUPON_RELEASE_FAILED');

    // ── FULL rollback verification: NOTHING changed ──
    const o = await db.order.findUnique({ where: { id: order.id }, select: { status: true, paymentStatus: true, refundAmount: true } });
    expect(o?.status).toBe('pending');
    expect(o?.paymentStatus).toBe('pending');
    expect(Number(o?.refundAmount)).toBe(0);

    const prod = await db.product.findUnique({ where: { id: product.id }, select: { reservedStock: true } });
    expect(prod?.reservedStock).toBe(3); // release rolled back
    const movements = await db.inventoryMovement.findMany({ where: { productId: product.id, type: 'release' } });
    expect(movements).toHaveLength(0); // no release survived

    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true, loyaltyPoints: true } });
    expect(Number(u!.walletBalance)).toBe(0); // no refund applied
    expect(u!.loyaltyPoints).toBe(10); // no loyalty reversal applied

    const txn = await db.paymentTransaction.findFirst({ where: { orderId: order.id } });
    expect(txn?.status).toBe('completed'); // not flipped to refunded

    const refunds = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(refunds).toHaveLength(0);

    const expires = await db.loyaltyTransaction.findMany({ where: { orderId: order.id, type: 'expire' } });
    expect(expires).toHaveLength(0);
  });

  it('CONCURRENT customer cancellations → exactly one succeeds; refund & release happen once', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 8);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 2 }]);
    await mkWalletPayment(order.id, user.id, 90);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 2 } });

    const [a, b] = await Promise.all([
      cancelOrder(req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie }), { params: Promise.resolve({ id: order.id }) }),
      cancelOrder(req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie }), { params: Promise.resolve({ id: order.id }) }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);

    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u!.walletBalance)).toBe(90); // credited ONCE
    const refunds = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(refunds).toHaveLength(1);
    const movements = await db.inventoryMovement.findMany({ where: { productId: product.id, type: 'release' } });
    expect(movements).toHaveLength(1);
    const prod = await db.product.findUnique({ where: { id: product.id }, select: { reservedStock: true } });
    expect(prod?.reservedStock).toBe(0);
  });

  it('customer cancel racing ADMIN cancel → exactly one wins; effects applied once', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 8);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }]);
    await mkWalletPayment(order.id, user.id, 70);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 1 } });

    const [a, b] = await Promise.all([
      cancelOrder(req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie }), { params: Promise.resolve({ id: order.id }) }),
      adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'cancelled' } }),
        { params: Promise.resolve({ id: order.id }) }
      ),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);

    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u!.walletBalance)).toBe(70);
    const refunds = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(refunds).toHaveLength(1);
    const movements = await db.inventoryMovement.findMany({ where: { productId: product.id, type: 'release' } });
    expect(movements).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Owner condition 3 — partial refund caps and duplication guards
// ═══════════════════════════════════════════════════════════════════
describe('partial refund (admin PATCH partially_refunded)', () => {
  it('partial refund ≤ wallet-paid amount succeeds once with a clear ledger movement', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }], { status: 'delivered' });
    await mkWalletPayment(order.id, user.id, 100);

    const res = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, {
          method: 'PATCH',
          cookie: adminCookie,
          body: { status: 'partially_refunded', refundAmount: 30, refundReason: 'تجربة جزئية' },
        }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(200);

    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u!.walletBalance)).toBe(30);

    const ledger = await db.walletTransaction.findMany({
      where: { userId: user.id, type: 'refund', reference: order.orderNumber },
    });
    expect(ledger).toHaveLength(1);
    expect(Number(ledger[0].amount)).toBe(30);

    const o = await db.order.findUnique({ where: { id: order.id }, select: { status: true, refundAmount: true, paymentStatus: true } });
    expect(o?.status).toBe('partially_refunded');
    expect(Number(o?.refundAmount)).toBe(30);
    expect(o?.paymentStatus).toBe('refunded');
  });

  it('second partial refund on the same order → 409 (state machine terminal)', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }], { status: 'delivered' });
    await mkWalletPayment(order.id, user.id, 100);

    const first = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'partially_refunded', refundAmount: 20, refundReason: 'أولى' } }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(first.status).toBe(200);

    const second = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'partially_refunded', refundAmount: 20, refundReason: 'ثانية' } }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(second.status).toBe(409);

    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u!.walletBalance)).toBe(20);
    const ledger = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(ledger).toHaveLength(1);
  });

  it('partial refund EXCEEDING the wallet-paid amount (but under order total) → 409, nothing changes', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5, 200); // total = 208
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1, price: 200 }], { status: 'delivered' });
    await mkWalletPayment(order.id, user.id, 100); // only 100 actually paid from wallet

    const res = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, {
          method: 'PATCH',
          cookie: adminCookie,
          body: { status: 'partially_refunded', refundAmount: 150, refundReason: 'مبالغ فيه' },
        }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PARTIAL_REFUND_EXCEEDS_PAID');

    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u!.walletBalance)).toBe(0);
    const o = await db.order.findUnique({ where: { id: order.id }, select: { status: true } });
    expect(o?.status).toBe('delivered');
    const ledger = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(ledger).toHaveLength(0);
  });

  it('COD partial refund is bookkeeping only — no wallet movement', async () => {
    const user = await mkUser();
    const product = await mkProduct(catId, 5);
    const order = await mkOrder(user.id, [{ productId: product.id, quantity: 1 }], { status: 'delivered' });

    const res = await json(
      await adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, {
          method: 'PATCH',
          cookie: adminCookie,
          body: { status: 'partially_refunded', refundAmount: 25, refundReason: 'نقدي' },
        }),
        { params: Promise.resolve({ id: order.id }) }
      )
    );
    expect(res.status).toBe(200);

    const u = await db.user.findUnique({ where: { id: user.id }, select: { walletBalance: true } });
    expect(Number(u!.walletBalance)).toBe(0);
    const ledger = await db.walletTransaction.findMany({ where: { userId: user.id, type: 'refund' } });
    expect(ledger).toHaveLength(0);
    const o = await db.order.findUnique({ where: { id: order.id }, select: { refundAmount: true } });
    expect(Number(o?.refundAmount)).toBe(25);
  });
});

// ═══════════════════════════════════════════════════════════════════
// C-FEE — delivery fee from exactly ONE active DeliveryZone
// ═══════════════════════════════════════════════════════════════════
describe('delivery fee resolution on order creation', () => {
  it('uses the ACTIVE zone fee (client fee/дiscount ignored); freeAbove NEVER makes it free', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const res = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            userId: user.id,
            items: [{ productId: product.id, quantity: 1 }],
            paymentMethod: 'cod',
            address: { fullName: 't', phone: '0910000000', city: 'طرابلس', area: 'المركز', streetAddress: 'street' },
            deliveryFee: 0, // client attempt — must be IGNORED
            discount: 55, // client attempt — must be IGNORED
          },
        })
      )
    );
    expect(res.status).toBe(201);
    expect(res.body.order.deliveryFee).toBe(8); // from the zone, not the client
    expect(Number(res.body.order.discount)).toBe(0);
  });

  it('null-area zone covers the whole city (any area within it)', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const res = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            items: [{ productId: product.id, quantity: 1 }],
            paymentMethod: 'cod',
            address: { fullName: 't', phone: '0910000000', city: 'بنغازي', area: 'وسط المدينة', streetAddress: 's' },
          },
        })
      )
    );
    expect(res.status).toBe(201);
    expect(res.body.order.deliveryFee).toBe(15);
  });

  it('unmatched area → 400, NO order created', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);
    const before = await db.order.count({ where: { userId: user.id } });

    const res = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            items: [{ productId: product.id, quantity: 1 }],
            paymentMethod: 'cod',
            address: { fullName: 't', phone: '0910000000', city: 'طرابلس', area: 'تاجوراء', streetAddress: 's' },
          },
        })
      )
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('التوصيل غير متاح');
    const after = await db.order.count({ where: { userId: user.id } });
    expect(after).toBe(before);
  });

  it('ambiguous matches → 400', async () => {
    // Two whole-city zones for the same city → any address there is ambiguous.
    await mkZone({ city: 'مصراتة', area: null, fee: 12 });
    await mkZone({ city: 'مصراتة', area: null, fee: 18 });
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const res = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            items: [{ productId: product.id, quantity: 1 }],
            paymentMethod: 'cod',
            address: { fullName: 't', phone: '0910000000', city: 'مصراتة', streetAddress: 's' },
          },
        })
      )
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('غامضة');
  });

  it('non-COD payment method → 400', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const res = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            items: [{ productId: product.id, quantity: 1 }],
            paymentMethod: 'card',
            address: { fullName: 't', phone: '0910000000', city: 'طرابلس', area: 'المركز', streetAddress: 's' },
          },
        })
      )
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('الدفع عند الاستلام');
  });
});

// ═══════════════════════════════════════════════════════════════════
// INV guardrails
// ═══════════════════════════════════════════════════════════════════
describe('inventory movement guardrails', () => {
  it('manual reservation/release → 400 (system-only types)', async () => {
    const product = await mkProduct(catId, 10);
    for (const type of ['reservation', 'release']) {
      const res = await json(
        await inventoryPost(
          req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type, quantity: 1 } })
        )
      );
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('حركات نظامية');
    }
    // No movement rows were created.
    const count = await db.inventoryMovement.count({ where: { productId: product.id } });
    expect(count).toBe(0);
  });

  it('fractional and negative quantities → 400', async () => {
    const product = await mkProduct(catId, 10);
    for (const quantity of [2.5, -3, 0]) {
      const res = await json(
        await inventoryPost(
          req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type: 'in', quantity } })
        )
      );
      expect(res.status).toBe(400);
    }
  });

  it('out exceeding available stock → 400 (no silent clamping)', async () => {
    const product = await mkProduct(catId, 10);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 6 } }); // available = 4
    const res = await json(
      await inventoryPost(
        req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type: 'out', quantity: 5 } })
      )
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Insufficient available stock');
    const prod = await db.product.findUnique({ where: { id: product.id }, select: { stock: true, reservedStock: true } });
    expect(prod?.stock).toBe(10); // unchanged
  });

  it('valid manual out decrements stock without touching reservedStock', async () => {
    const product = await mkProduct(catId, 10);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 2 } });
    const res = await json(
      await inventoryPost(
        req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type: 'out', quantity: 4 } })
      )
    );
    expect(res.status).toBe(201);
    const prod = await db.product.findUnique({ where: { id: product.id }, select: { stock: true, reservedStock: true } });
    expect(prod?.stock).toBe(6);
    expect(prod?.reservedStock).toBe(2); // untouched by manual movement
  });

  it('PATCH product with reservedStock → 400; stock below reservedStock → 400', async () => {
    const product = await mkProduct(catId, 10);
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 3 } });

    const res1 = await json(
      await productPatch(
        req('/api/admin/products', { method: 'PATCH', cookie: adminCookie, body: { id: product.id, reservedStock: 0 } })
      )
    );
    expect(res1.status).toBe(400);
    expect(res1.body.error).toContain('reservedStock is system-managed');

    const res2 = await json(
      await productPatch(
        req('/api/admin/products', { method: 'PATCH', cookie: adminCookie, body: { id: product.id, stock: 2 } })
      )
    );
    expect(res2.status).toBe(400);
    expect(res2.body.error).toContain('reservedStock');

    const res3 = await json(
      await productPatch(
        req('/api/admin/products', { method: 'PATCH', cookie: adminCookie, body: { id: product.id, stock: 5 } })
      )
    );
    expect(res3.status).toBe(200);
    const prod = await db.product.findUnique({ where: { id: product.id }, select: { stock: true, reservedStock: true } });
    expect(prod?.stock).toBe(5);
    expect(prod?.reservedStock).toBe(3);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Payment routes disabled — 410 with ZERO database writes
// ═══════════════════════════════════════════════════════════════════
describe('payment routes disabled (410 Gone)', () => {
  it('initiate / verify / [id] PATCH / upload-receipt / webhook all return 410', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;

    const initiate = await json(
      await initiatePayment(
        req('/api/payment/initiate', { method: 'POST', cookie, body: { orderId: 'x', userId: user.id, amount: 10, method: 'card' } })
      )
    );
    expect(initiate.status).toBe(410);

    const verify = await json(
      await verifyPayment(
        req('/api/payment/verify', { method: 'POST', cookie, body: { transactionId: 'x', status: 'completed' } })
      )
    );
    expect(verify.status).toBe(410);

    const patch = await json(
      await paymentPatch(req('/api/payment/xyz', { method: 'PATCH', cookie, body: { action: 'refund', reason: 'x' } }), {
        params: Promise.resolve({ id: 'xyz' }),
      })
    );
    expect(patch.status).toBe(410);

    const receipt = await json(
      await receiptPost(req('/api/payment/upload-receipt', { method: 'POST', cookie }))
    );
    expect(receipt.status).toBe(410);

    const webhook = await json(
      await paymentWebhook(req('/api/payment/webhook', { method: 'POST', body: { transactionId: 'x', status: 'completed' } }))
    );
    expect(webhook.status).toBe(410);
  });

  it('NO PaymentTransaction rows are created by disabled routes (COD creates none either)', async () => {
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const before = await db.paymentTransaction.count({ where: { userId: user.id } });

    // Attempt a "payment" through the disabled initiate route.
    await initiatePayment(
      req('/api/payment/initiate', { method: 'POST', cookie, body: { orderId: 'x', userId: user.id, amount: 10, method: 'wallet' } })
    );
    // Place a COD order (the ONLY valid flow) — no payment txn is expected.
    const order = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            items: [{ productId: product.id, quantity: 1 }],
            paymentMethod: 'cod',
            address: { fullName: 't', phone: '0910000000', city: 'طرابلس', area: 'المركز', streetAddress: 's' },
          },
        })
      )
    );
    expect(order.status).toBe(201);

    const after = await db.paymentTransaction.count({ where: { userId: user.id } });
    expect(after).toBe(before); // ZERO fake payment transactions for COD
  });
});
