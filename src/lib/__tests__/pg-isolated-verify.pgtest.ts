// @vitest-environment node
/**
 * PG-isolated verification — Group 5 (owner order §6-5/§5-3):
 * "نجاح SQLite لا يكفي لإثبات صحة سلوك الأقفال والتزامن على PostgreSQL —
 *  يجب أن تكون هناك مرحلة اختبار على PostgreSQL معزول، خصوصاً لـ F-1 وF-6".
 *
 * Runs the SAME route handlers against a REAL PostgreSQL 17.2 engine
 * (embedded Zonky cluster, 127.0.0.1:5499, database nabh_f_verify — created
 * and pushed fresh for this run; throwaway, NOT production/shared).
 *
 * Covers the concurrency fixes on real row-level locking:
 *   PG-1  F-1  concurrent journal post → [200,409], balance effect EXACTLY once
 *   PG-2  F-6  concurrent orders for the last unit → [201,400], reservation never exceeds stock
 *   PG-3  F-5  concurrent EzonePay initiates → [200,409], ONE active session
 *              (the pg_advisory_xact_lock path EXECUTES for real here)
 *   PG-4  F-8  concurrent customer + admin cancellation → [200,409],
 *              wallet credited ONCE, ONE formal Refund row
 *
 * MUST be run in ISOLATION (its own vitest invocation) — the Prisma client
 * singleton is chosen per worker, and this file selects the PG client.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// ─── PostgreSQL client selection ────────────────────────────────────────
// NOTE: db.ts captures `isSupabaseEnabled` at MODULE LOAD — this in-file
// assignment is documentation only. The ACTUAL selection happens through the
// SHELL environment of the dedicated runner:
//   SUPABASE_DATABASE_URL='postgresql://postgres@127.0.0.1:5499/nabh_f_verify' \
//     bunx vitest run --config vitest.pg.config.mts
// (see the F-round report: an in-file-only assignment proved too late due to
// import hoisting and selected the sqlite client instead.)
delete process.env.DATABASE_URL;
process.env.SUPABASE_DATABASE_URL = 'postgresql://postgres@127.0.0.1:5499/nabh_f_verify';
process.env.JWT_SECRET ||= 'vitest-jwt-secret-key-for-testing-only-32chars';
process.env.EZONEPAY_MODE = 'mock';

import { db } from '@/lib/db';
import { createSessionToken } from '@/lib/jwt-session';
import { NextRequest } from 'next/server';
import { PATCH as journalPatch, POST as journalPost } from '@/app/api/admin/financial/journal/route';
import { POST as ledgerAcctPost } from '@/app/api/admin/financial/ledger/route';
import { POST as createOrder } from '@/app/api/orders/route';
import { POST as customerCancel } from '@/app/api/orders/[id]/cancel/route';
import { PATCH as adminOrderPatch } from '@/app/api/admin/orders/[id]/route';
import { POST as ezpInitiate } from '@/app/api/payment/ezonepay/initiate/route';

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

// minimal in-process EzonePay stub (only /payment-link/new is needed here)
let stubServer: http.Server | null = null;

beforeAll(async () => {
  stubServer = http.createServer((reqMsg, res) => {
    res.setHeader('content-type', 'application/json');
    if (reqMsg.method === 'POST' && reqMsg.url === '/payment-link/new') {
      res.end(JSON.stringify({ data: { id: Date.now() % 100000, link: `http://stub.example/pay/${Date.now()}` } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => stubServer!.listen(0, '127.0.0.1', () => resolve()));
  const port = (stubServer!.address() as AddressInfo).port;
  process.env.EZONEPAY_MOCK_BASE_URL = `http://127.0.0.1:${port}`;

  // Cross-run hygiene on the throwaway PG database.
  await db.refund.deleteMany({});
  await db.paymentTransaction.deleteMany({});
  await db.walletTransaction.deleteMany({});
  await db.loyaltyTransaction.deleteMany({});
  await db.inventoryMovement.deleteMany({});
  await db.orderStatusLog.deleteMany({});
  await db.journalEntry.deleteMany({});
  await db.journalEntryLine.deleteMany({});
  await db.ledgerAccount.deleteMany({});
  await db.orderItem.deleteMany({});
  await db.address.deleteMany({});
  await db.order.deleteMany({});
  await db.coupon.deleteMany({});
  await db.product.deleteMany({});
  await db.category.deleteMany({});
  await db.deliveryZone.deleteMany({});
  await db.shipment.deleteMany({});
  await db.shippingCarrier.deleteMany({});
  await db.notification.deleteMany({});
  await db.auditLog.deleteMany({});
  await db.userSession.deleteMany({});
  await db.user.deleteMany({});
});

afterAll(async () => {
  await new Promise<void>((resolve) => stubServer?.close(() => resolve()));
  await db.refund.deleteMany({});
  await db.paymentTransaction.deleteMany({});
  await db.walletTransaction.deleteMany({});
  await db.loyaltyTransaction.deleteMany({});
  await db.inventoryMovement.deleteMany({});
  await db.orderStatusLog.deleteMany({});
  await db.journalEntry.deleteMany({});
  await db.journalEntryLine.deleteMany({});
  await db.ledgerAccount.deleteMany({});
  await db.orderItem.deleteMany({});
  await db.address.deleteMany({});
  await db.order.deleteMany({});
  await db.coupon.deleteMany({});
  await db.product.deleteMany({});
  await db.category.deleteMany({});
  await db.deliveryZone.deleteMany({});
  await db.shipment.deleteMany({});
  await db.shippingCarrier.deleteMany({});
  await db.notification.deleteMany({});
  await db.auditLog.deleteMany({});
  await db.userSession.deleteMany({});
  await db.user.deleteMany({});
  await db.$disconnect();
});

async function mkUser(role: 'customer' | 'admin' = 'customer') {
  return db.user.create({
    data: { phone: uniq('091') + '0000', name: 'PG ' + counter, role, walletBalance: 0, loyaltyPoints: 0 },
  });
}
const cookieFor = async (u: { id: string; role: string; phone: string }, platform: 'web' | 'admin' = 'web') =>
  `${platform === 'admin' ? 'admin_session' : 'session_token'}=${await createSessionToken(u, platform)}`;

async function ledgerAccounts(adminCookie: string) {
  const mk = async (code: string, type: string) =>
    json(
      await ledgerAcctPost(req('/api/admin/financial/ledger', {
        method: 'POST', cookie: adminCookie,
        body: { code, nameAr: code, nameEn: code, type, category: 'current_asset' },
      }))
    );
  const cash = await mk(uniq('1'), 'asset');
  const revenue = await mk(uniq('2'), 'revenue');
  return { cash: cash.body, revenue: revenue.body };
}

describe('PG-isolated concurrency verification (Group 5)', () => {
  it('PG-1 (F-1) concurrent journal posting on REAL PostgreSQL: [200,409], balance effect EXACTLY once', async () => {
    const admin = await mkUser('admin');
    const adminCookie = await cookieFor(admin, 'admin');
    const { cash, revenue } = await ledgerAccounts(adminCookie);
    expect(cash.id).toBeTruthy();

    const draft = await json(
      await journalPost(req('/api/admin/financial/journal', {
        method: 'POST', cookie: adminCookie,
        body: {
          descriptionAr: 'PG سباق ترحيل',
          entryDate: new Date().toISOString(),
          lines: [
            { accountId: cash.id, debit: 40, credit: 0 },
            { accountId: revenue.id, debit: 0, credit: 40 },
          ],
        },
      }))
    );
    expect(draft.status).toBe(201);

    const [a, b] = await Promise.all([
      journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: draft.body.id, status: 'posted' } })),
      journalPatch(req('/api/admin/financial/journal', { method: 'PATCH', cookie: adminCookie, body: { id: draft.body.id, status: 'posted' } })),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);

    const c = await db.ledgerAccount.findUniqueOrThrow({ where: { id: cash.id } });
    const r = await db.ledgerAccount.findUniqueOrThrow({ where: { id: revenue.id } });
    expect(Number(c.balance)).toBe(40); // applied EXACTLY once
    expect(Number(r.balance)).toBe(40);
  });

  it('PG-2 (F-6) concurrent orders for the LAST unit on REAL PostgreSQL: [201,400], reservation never exceeds stock', async () => {
    const cat = await db.category.create({ data: { nameAr: 'PG فئة', nameEn: 'PG Cat', slug: uniq('slug') } });
    await db.deliveryZone.create({ data: { nameAr: uniq('منطقة'), nameEn: uniq('Zone'), city: 'طرابلس', fee: 8, freeAbove: 100, isActive: true } });

    for (let round = 0; round < 5; round++) {
      const product = await db.product.create({
        data: { categoryId: cat.id, nameAr: 'PG منتج', nameEn: 'PG Product', sku: uniq('SKU'), price: 50, images: '[]', stock: 1, reservedStock: 0 },
      });
      const u1 = await mkUser();
      const u2 = await mkUser();
      const body = {
        items: [{ productId: product.id, quantity: 1 }],
        paymentMethod: 'cod',
        address: { fullName: 't', phone: '0910000000', city: 'طرابلس', streetAddress: 's' },
      };
      const [a, b] = await Promise.all([
        createOrder(req('/api/orders', { method: 'POST', cookie: await cookieFor(u1), body })),
        createOrder(req('/api/orders', { method: 'POST', cookie: await cookieFor(u2), body })),
      ]);
      const statuses = [a.status, b.status].sort().join(',');
      expect(statuses).toBe('201,400');
      const p = await db.product.findUniqueOrThrow({ where: { id: product.id } });
      expect(p.reservedStock).toBeLessThanOrEqual(p.stock); // never oversold
      expect(p.reservedStock).toBe(1);
    }
  }, 60_000);

  it('PG-3 (F-5) concurrent EzonePay initiates on REAL PostgreSQL (advisory lock executes): [200,409], ONE active session', async () => {
    const user = await mkUser();
    const cat = await db.category.create({ data: { nameAr: 'PG دفع', nameEn: 'PG Pay', slug: uniq('slug') } });
    const product = await db.product.create({
      data: { categoryId: cat.id, nameAr: 'PG منتج', nameEn: 'PG Product', sku: uniq('SKU'), price: 92, images: '[]', stock: 5, reservedStock: 0 },
    });
    const order = await db.order.create({
      data: {
        userId: user.id, orderNumber: uniq('NM'), status: 'pending', paymentMethod: 'ezonepay',
        paymentStatus: 'pending', subtotal: 92, deliveryFee: 8, discount: 0, total: 100, currency: 'LYD',
      },
    });
    const cookie = await cookieFor(user);
    const initiate = async () => json(await ezpInitiate(req('/api/payment/ezonepay/initiate', { method: 'POST', cookie, body: { orderId: order.id } })));

    const [a, b] = await Promise.all([initiate(), initiate()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const active = await db.paymentTransaction.findMany({ where: { orderId: order.id, status: { in: ['pending', 'processing'] } } });
    expect(active).toHaveLength(1); // never two parallel collectable links
  });

  it('PG-4 (F-8/W-08) concurrent customer + admin cancellation on REAL PostgreSQL: [200,409], wallet credited ONCE, ONE Refund row', async () => {
    const user = await mkUser();
    const admin = await mkUser('admin');
    const adminCookie = await cookieFor(admin, 'admin');
    const cat = await db.category.create({ data: { nameAr: 'PG إلغاء', nameEn: 'PG Cancel', slug: uniq('slug') } });
    const product = await db.product.create({
      data: { categoryId: cat.id, nameAr: 'PG منتج', nameEn: 'PG Product', sku: uniq('SKU'), price: 100, images: '[]', stock: 5, reservedStock: 0 },
    });
    const order = await db.order.create({
      data: {
        userId: user.id, orderNumber: uniq('NM'), status: 'pending', paymentMethod: 'wallet',
        paymentStatus: 'paid', subtotal: 100, deliveryFee: 0, discount: 0, total: 100, currency: 'LYD',
        items: { create: [{ productId: product.id, nameAr: 'بند', nameEn: 'Item', price: 100, quantity: 1, total: 100 }] },
      },
    });
    await db.paymentTransaction.create({
      data: { orderId: order.id, userId: user.id, amount: 100, currency: 'LYD', method: 'wallet', status: 'completed', gatewayName: 'wallet', paidAt: new Date() },
    });
    await db.product.update({ where: { id: product.id }, data: { reservedStock: 1 } });

    const [customer, adminRes] = await Promise.all([
      customerCancel(
        req(`/api/orders/${order.id}/cancel`, { method: 'POST', cookie: await cookieFor(user), body: { reason: 'PG سباق العميل' } }),
        { params: Promise.resolve({ id: order.id }) }
      ),
      adminOrderPatch(
        req(`/api/admin/orders/${order.id}`, { method: 'PATCH', cookie: adminCookie, body: { status: 'cancelled', refundReason: 'PG سباق الإدارة' } }),
        { params: Promise.resolve({ id: order.id }) }
      ),
    ]);
    expect([customer.status, adminRes.status].sort()).toEqual([200, 409]);

    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(Number(u.walletBalance)).toBe(100); // credited EXACTLY once
    expect(await db.walletTransaction.count({ where: { userId: user.id, type: 'refund' } })).toBe(1);
    const refunds = await db.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    const o = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o.status).toBe('cancelled');
    expect(o.paymentStatus).toBe('refunded');
  });
});
