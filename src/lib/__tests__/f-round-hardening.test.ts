// @vitest-environment node
/**
 * F-1..F-9 round — Group 5 hardening guards.
 *
 *  §A legacy payment module (PAY-01..03): src/lib/payment.ts is DEAD CODE
 *     (zero callers, proven by grep in this round). Per the owner's order its
 *     unsafe behavior is REMOVED — every write path now fails closed with
 *     ZERO database writes, so a future re-wiring can never resurrect:
 *     simulated card success, wallet deduction without CAS, wallet refunds
 *     without the formal Refund entity.
 *  §B inventory atomicity (INV-01/02): manual in/return/adjustment movements
 *     use atomic increments — concurrent additions must BOTH land (no lost
 *     update), and concurrent `out` beyond availability must leave exactly
 *     one winner with a full rollback for the loser.
 *
 * Runs against a DEDICATED throwaway SQLite DB — the dev DB is never touched.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

process.env.DATABASE_URL = 'file:/home/z/my-project/db/f-round-hardening-test.db?connection_limit=1';
delete process.env.SUPABASE_DATABASE_URL;
process.env.JWT_SECRET ||= 'vitest-jwt-secret-key-for-testing-only-32chars';

import { db } from '@/lib/db';
import { createSessionToken } from '@/lib/jwt-session';
import { NextRequest } from 'next/server';
import { initiatePayment, verifyPayment, refundPayment, LEGACY_PAYMENT_PATH_CLOSED } from '@/lib/payment';
import { POST as inventoryPost } from '@/app/api/admin/inventory/route';

let counter = 0;
const uniq = (p: string) => `${p}-${Date.now()}-${counter++}`;

const json = async (res: Response) => ({ status: res.status, body: await res.json().catch(() => ({})) });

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

let adminCookie: string;
let catId: string;

beforeAll(async () => {
  const admin = await db.user.create({
    data: { phone: uniq('091') + '0001', name: 'F Admin', role: 'admin', walletBalance: 0, loyaltyPoints: 0 },
  });
  adminCookie = `admin_session=${await createSessionToken(admin, 'admin')}`;
  catId = (await db.category.create({ data: { nameAr: 'تصلب', nameEn: 'Hardening', slug: uniq('slug') } })).id;
});

afterAll(async () => {
  await db.refund.deleteMany({});
  await db.paymentTransaction.deleteMany({});
  await db.walletTransaction.deleteMany({});
  await db.inventoryMovement.deleteMany({});
  await db.auditLog.deleteMany({});
  await db.orderStatusLog.deleteMany({});
  await db.address.deleteMany({});
  await db.order.deleteMany({});
  await db.product.deleteMany({});
  await db.category.deleteMany({});
  await db.userSession.deleteMany({});
  await db.user.deleteMany({});
  await db.$disconnect();
});

// ═════════════════════════════════════════════════════════════════════════
// §A — legacy payment module: fail-closed, zero writes
// ═════════════════════════════════════════════════════════════════════════
describe('§A legacy payment module is fail-closed (Group 5)', () => {
  it('PAY-01 initiatePayment NEVER simulates success and writes NOTHING (card included)', async () => {
    const user = await db.user.create({
      data: { phone: uniq('091') + '0002', name: 'Pay User', role: 'customer', walletBalance: 50, loyaltyPoints: 0 },
    });
    const before = await db.paymentTransaction.count();

    // Card with NO gateway configured — the OLD behavior simulated success here.
    const card = await initiatePayment({
      orderId: 'nonexistent-order', userId: user.id, amount: 30, method: 'card', currency: 'LYD',
      cardLast4: '4242', cardExpiry: '12/30', cardBrand: 'visa',
    });
    expect(card.success).toBe(false);
    expect(card.error).toContain(LEGACY_PAYMENT_PATH_CLOSED);

    // Wallet — the OLD behavior deducted the balance unconditionally.
    const wallet = await initiatePayment({ orderId: 'nonexistent-order', userId: user.id, amount: 30, method: 'wallet' });
    expect(wallet.success).toBe(false);
    expect(wallet.error).toContain(LEGACY_PAYMENT_PATH_CLOSED);

    // COD — closed too (COD is handled inside order creation, not here).
    const cod = await initiatePayment({ orderId: 'nonexistent-order', userId: user.id, amount: 30, method: 'cod' });
    expect(cod.success).toBe(false);

    const after = await db.paymentTransaction.count();
    expect(after).toBe(before); // ZERO writes of any kind
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(50); // wallet untouched
  });

  it('PAY-02 refundPayment REFUSES: no payment flip, no wallet credit, no ledger rows', async () => {
    const user = await db.user.create({
      data: { phone: uniq('091') + '0003', name: 'Ref User', role: 'customer', walletBalance: 0, loyaltyPoints: 0 },
    });
    const order = await db.order.create({
      data: {
        userId: user.id, orderNumber: uniq('NM'), status: 'delivered', paymentMethod: 'wallet',
        paymentStatus: 'paid', subtotal: 80, deliveryFee: 0, discount: 0, total: 80, currency: 'LYD',
      },
    });
    const txn = await db.paymentTransaction.create({
      data: { orderId: order.id, userId: user.id, amount: 80, currency: 'LYD', method: 'wallet', status: 'completed', gatewayName: 'wallet', paidAt: new Date() },
    });

    const res = await refundPayment(txn.id, 'legacy shortcut attempt');
    expect(res.success).toBe(false);
    expect(res.error).toContain(LEGACY_PAYMENT_PATH_CLOSED);

    const untouched = await db.paymentTransaction.findUniqueOrThrow({ where: { id: txn.id } });
    expect(untouched.status).toBe('completed'); // NOT flipped to refunded
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(0); // no credit
    expect(await db.walletTransaction.count({ where: { userId: user.id, type: 'refund' } })).toBe(0);
    expect(await db.refund.count({ where: { orderId: order.id } })).toBe(0); // no fake Refund rows
  });

  it('PAY-03 verifyPayment REFUSES caller-supplied statuses: a customer can never "verify" its own payment', async () => {
    const user = await db.user.create({
      data: { phone: uniq('091') + '0004', name: 'Ver User', role: 'customer', walletBalance: 0, loyaltyPoints: 0 },
    });
    const txn = await db.paymentTransaction.create({
      data: { orderId: null, userId: user.id, amount: 10, currency: 'LYD', method: 'card', status: 'pending', gatewayName: 'legacy' },
    });
    const res = await verifyPayment(txn.id, { status: 'completed', gatewayTxnId: 'FAKE-1' });
    expect(res.success).toBe(false);
    expect(res.error).toContain(LEGACY_PAYMENT_PATH_CLOSED);
    const untouched = await db.paymentTransaction.findUniqueOrThrow({ where: { id: txn.id } });
    expect(untouched.status).toBe('pending'); // self-verification impossible
  });
});

// ═════════════════════════════════════════════════════════════════════════
// §B — inventory atomicity under concurrency (Group 5)
// ═════════════════════════════════════════════════════════════════════════
describe('§B inventory movements are atomic under concurrency (Group 5)', () => {
  async function mkProduct(stock: number) {
    return db.product.create({
      data: {
        categoryId: catId, nameAr: 'منتج تصلب', nameEn: 'Hardening product', sku: uniq('SKU'),
        price: 20, images: '[]', stock, reservedStock: 0,
      },
    });
  }

  it('INV-01 two CONCURRENT `in` movements both land — no lost update', async () => {
    const product = await mkProduct(10);
    const [a, b] = await Promise.all([
      inventoryPost(req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type: 'in', quantity: 10 } })),
      inventoryPost(req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type: 'in', quantity: 10 } })),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 201]);
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.stock).toBe(30); // 10 + 10 + 10 — the OLD read-then-write bug kept 20
    expect(await db.inventoryMovement.count({ where: { productId: product.id, type: 'in' } })).toBe(2);
  }, 30_000);

  it('INV-02 CONCURRENT `out` beyond availability: exactly ONE winner, full rollback for the loser', async () => {
    const product = await mkProduct(30);
    const [a, b] = await Promise.all([
      inventoryPost(req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type: 'out', quantity: 20 } })),
      inventoryPost(req('/api/admin/inventory', { method: 'POST', cookie: adminCookie, body: { productId: product.id, type: 'out', quantity: 20 } })),
    ]);
    const statuses = [a.status, b.status].sort();
    // The loser may fail at the OUTER availability pre-check (400) or at the
    // in-transaction CAS (409) depending on the race window — both are a
    // correct full-rollback refusal; exactly ONE winner is the invariant.
    expect(statuses[0]).toBe(201);
    expect([400, 409]).toContain(statuses[1]);
    const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.stock).toBe(10); // deducted exactly once
    expect(await db.inventoryMovement.count({ where: { productId: product.id, type: 'out' } })).toBe(1);
  }, 30_000);
});
