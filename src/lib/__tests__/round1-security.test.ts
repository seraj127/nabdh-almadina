// @vitest-environment node
/**
 * Round-1 security & C-1 tests (authorized execution — الجولة الأولى).
 *
 * Runs against the SAME dedicated throwaway SQLite DB as the phase-1 suite
 * (db/phase1-test.db) — created once via a schema-only `prisma db push`
 * that never touches db/custom.db. No seed runs, no production data.
 *
 * Coverage (Round-1 authorization):
 *  1. C-1 shared fee-adjudication unit (src/lib/delivery-fee.ts):
 *     - deterministic normalization (input → output examples)
 *     - legal-identity count gate over ALL records (active AND disabled)
 *     - fee must be finite and strictly > 0 (§5.5/§3)
 *     - seven-class error contract (§5.6)
 *  2. orders route via the shared unit (+ EzonePay fail-closed per §3)
 *  3. SEC-01 — contact GET admin-gated, POST stays public
 *  4. SEC-02 — delivery-zones/[id] PUT/DELETE admin-gated + fee>0 guard
 *  5. SEC-03 — PATCH cancel CAS: exactly-one winner, single stock/coupon/
 *     loyalty release under a concurrent double-cancel race
 *  6. admin/seed §6 six items — flag fail-closed, shared-unit fees, single
 *     transaction, run log + per-item lineage
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

process.env.DATABASE_URL = 'file:/home/z/my-project/db/phase1-test.db';
delete process.env.SUPABASE_DATABASE_URL;
process.env.JWT_SECRET ||= 'vitest-jwt-secret-key-for-testing-only-32chars';
process.env.ADMIN_SEED_ENABLED = 'true'; // only for the §6 flag-on tests
delete process.env.EZONEPAY_MODE; // §3: gateway must default to disabled

import { db } from '@/lib/db';
import { createSessionToken } from '@/lib/jwt-session';
import { NextRequest } from 'next/server';
import {
  normalizeZoneText,
  resolveDeliveryFeeFromZones,
} from '@/lib/delivery-fee';

// Route handlers under test
import { POST as createOrder } from '@/app/api/orders/route';
import { PATCH as cancelPatch } from '@/app/api/orders/[id]/route';
import { GET as contactGet, POST as contactPost } from '@/app/api/contact/route';
import { PUT as zonePut, DELETE as zoneDelete } from '@/app/api/delivery-zones/[id]/route';
import { POST as adminSeedPost } from '@/app/api/admin/seed/route';

// ─── Helpers ─────────────────────────────────────────────────────
let counter = 0;
const uniq = (p: string) => `${p}-${Date.now()}-${counter++}`;

async function mkUser(role: 'customer' | 'admin' = 'customer', extra: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      phone: uniq('091') + '0000',
      name: 'R1 Tester ' + counter,
      role,
      walletBalance: 0,
      loyaltyPoints: 0,
      ...extra,
    },
  });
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

const json = async (res: Response) => ({ status: res.status, body: await res.json().catch(() => ({})) });

async function mkCategory() {
  return db.category.create({ data: { nameAr: 'اختبار', nameEn: 'Test', slug: uniq('slug') } });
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

async function mkZone(data: {
  city: string;
  area?: string | null;
  fee: number;
  isActive?: boolean;
  nameAr?: string;
  nameEn?: string;
}) {
  return db.deliveryZone.create({
    data: {
      nameAr: data.nameAr ?? 'منطقة ' + uniq('z'),
      nameEn: data.nameEn ?? 'Zone ' + uniq('z'),
      city: data.city,
      area: data.area ?? null,
      fee: data.fee,
      freeAbove: 100, // intentionally present; must be IGNORED for fees
      isActive: data.isActive ?? true,
    },
  });
}

// Pure-unit zone records (no DB) — mirror of the Prisma shape the unit consumes
function zone(data: {
  city: string;
  area?: string | null;
  fee: number;
  isActive?: boolean;
  nameAr?: string;
  nameEn?: string;
}) {
  return {
    id: uniq('zid'),
    nameAr: data.nameAr ?? 'منطقة',
    nameEn: data.nameEn ?? 'Zone',
    city: data.city,
    area: data.area ?? null,
    fee: data.fee,
    estimatedDays: 3,
    isActive: data.isActive ?? true,
  };
}

// ─── Fixtures ─────────────────────────────────────────────────────
let admin: Awaited<ReturnType<typeof mkUser>>;
let adminCookie: string;
let catId: string;

// Full wipe in FK-safe order — makes each run self-contained even if a
// previous run died mid-cleanup (leftover users would otherwise push the
// seed test's customer out of the 15-order rotation).
async function wipeThrowawayDb() {
  await db.contactMessage.deleteMany({});
  await db.refund.deleteMany({});
  await db.paymentTransaction.deleteMany({});
  await db.orderStatusLog.deleteMany({});
  await db.orderItem.deleteMany({});
  await db.inventoryMovement.deleteMany({});
  await db.loyaltyTransaction.deleteMany({});
  await db.walletTransaction.deleteMany({});
  await db.order.deleteMany({});
  await db.review.deleteMany({});
  await db.coupon.deleteMany({});
  await db.deliveryZone.deleteMany({});
  await db.auditLog.deleteMany({});
  await db.product.deleteMany({});
  await db.category.deleteMany({});
  await db.address.deleteMany({});
  await db.vendor.deleteMany({});
  await db.userSession.deleteMany({});
  await db.user.deleteMany({});
}

beforeAll(async () => {
  await wipeThrowawayDb();

  admin = await mkUser('admin');
  adminCookie = `admin_session=${await mkToken(admin, 'admin')}`;
  catId = (await mkCategory()).id;
});

afterAll(async () => {
  // Cleanup the throwaway DB so the suite can be re-run cleanly.
  await wipeThrowawayDb();
  await db.$disconnect();
});

// ═══════════════════════════════════════════════════════════════════
// C-1 shared unit — pure adjudication (no DB)
// ═══════════════════════════════════════════════════════════════════
describe('delivery-fee unit — deterministic normalization', () => {
  it('documented input→output examples hold exactly', () => {
    // tatweel + diacritics removed — same name, different writing
    expect(normalizeZoneText('تـَطَـوِيل')).toBe('تطويل');
    // alef variants unified
    expect(normalizeZoneText('آلـمـراكز')).toBe('المراكز');
    // latin case + space collapsing
    expect(normalizeZoneText('  TaJouRa  ')).toBe('tajoura');
    // alef maqsura → yeh
    expect(normalizeZoneText('مصطوى')).toBe('مصطوي');
    // permitted variations must NOT merge different names:
    expect(normalizeZoneText('المركز')).not.toBe(normalizeZoneText('المراكز'));
    expect(normalizeZoneText('تاجوراء')).not.toBe(normalizeZoneText('جنزور'));
    expect(normalizeZoneText('')).toBe('');
    expect(normalizeZoneText(null)).toBe('');
  });
});

describe('delivery-fee unit — legal-identity count gate (§5)', () => {
  it('exactly one ACTIVE match → passes with its fee; freeAbove ignored', () => {
    const zones = [
      zone({ city: 'طرابلس', area: 'المركز', fee: 10 }),
    ];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'طرابلس', area: 'المركز' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.fee).toBe(10);
  });

  it('null-area zone covers the whole city (§-matching semantics)', () => {
    const zones = [zone({ city: 'بنغازي', area: null, fee: 15 })];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'بنغازي', area: 'وسط المدينة' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.fee).toBe(15);
  });

  it('city-wide zone + specific zone in same city → AMBIGUOUS (fail-closed)', () => {
    const zones = [
      zone({ city: 'مصراتة', area: null, fee: 12 }),
      zone({ city: 'مصراتة', area: 'الوسط', fee: 18 }),
    ];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'مصراتة', area: 'الوسط' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('ZONE_AMBIGUOUS');
      expect(res.httpStatus).toBe(400);
    }
  });

  it('DISABLED duplicate counts toward the legal identity → AMBIGUOUS, not silent pick', () => {
    // The authorization requires counting ALL records with the full legal
    // identity — disabled records INCLUDED. Two rows (city, area) — even
    // if one is disabled — are duplicate identities: reject.
    const zones = [
      zone({ city: 'طرابلس', area: 'المركز', fee: 10, isActive: true }),
      zone({ city: 'طرابلس', area: 'المركز', fee: 12, isActive: false }),
    ];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'طرابلس', area: 'المركز' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('ZONE_AMBIGUOUS');
  });

  it('single match but DISABLED → ZONE_INACTIVE (distinct class)', () => {
    const zones = [zone({ city: 'سبها', area: null, fee: 20, isActive: false })];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'سبها' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('ZONE_INACTIVE');
      expect(res.httpStatus).toBe(400);
    }
  });

  it('no match in city → ZONE_NOT_FOUND', () => {
    const zones = [zone({ city: 'طرابلس', area: 'المركز', fee: 10 })];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'طرابلس', area: 'الهضبة' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('ZONE_NOT_FOUND');
  });

  it('area exists under ANOTHER city → CITY_AREA_CONFLICT (distinct class)', () => {
    const zones = [
      zone({ city: 'طرابلس', area: 'المركز', fee: 10 }),
      zone({ city: 'تاجوراء', area: 'النوفليين', fee: 15 }),
    ];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'طرابلس', area: 'النوفليين' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('CITY_AREA_CONFLICT');
  });

  it('missing/empty city → ADDRESS_MISSING', () => {
    const res = resolveDeliveryFeeFromZones([zone({ city: 'طرابلس', fee: 10 })], { city: '   ' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('ADDRESS_MISSING');
  });

  it('fee 0 on an ACTIVE zone → FEE_CONFLICT — no free delivery under any circumstance (§3/§5.5)', () => {
    const zones = [zone({ city: 'طرابلس', area: 'المركز', fee: 0 })];
    const res = resolveDeliveryFeeFromZones(zones, { city: 'طرابلس', area: 'المركز' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('FEE_CONFLICT');
      expect(res.httpStatus).toBe(500); // price-table corruption class
    }
  });

  it('non-finite fee (NaN/Infinity) on an ACTIVE zone → FEE_CONFLICT', () => {
    for (const bad of [NaN, Infinity, -Infinity, -5]) {
      const zones = [zone({ city: 'طرابلس', area: 'المركز', fee: bad })];
      const res = resolveDeliveryFeeFromZones(zones, { city: 'طرابلس', area: 'المركز' });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('FEE_CONFLICT');
    }
  });
});

// ═══════════════════════════════════════════════════════════════════
// C-1 orders route — through the shared unit only
// ═══════════════════════════════════════════════════════════════════
describe('orders route uses the shared adjudication unit', () => {
  it('fee comes from the zone (client deliveryFee/discount ignored); freeAbove never applies', async () => {
    await mkZone({ city: 'مدينة-ر1-أ', area: 'الحي', fee: 7 });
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
            address: { fullName: 't', phone: '0910000000', city: 'مدينة-ر1-أ', area: 'الحي', streetAddress: 's' },
            deliveryFee: 0, // client attempt — must be IGNORED
            discount: 55, // client attempt — must be IGNORED
          },
        })
      )
    );
    expect(res.status).toBe(201);
    expect(res.body.order.deliveryFee).toBe(7); // from the zone only
    expect(Number(res.body.order.discount)).toBe(0);
  });

  it('disabled duplicate of the same identity → order rejected ZONE_AMBIGUOUS, nothing created', async () => {
    await mkZone({ city: 'مدينة-ر1-ب', area: 'الحي', fee: 7, isActive: true });
    await mkZone({ city: 'مدينة-ر1-ب', area: 'الحي', fee: 9, isActive: false }); // disabled duplicate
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
            address: { fullName: 't', phone: '0910000000', city: 'مدينة-ر1-ب', area: 'الحي', streetAddress: 's' },
          },
        })
      )
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ZONE_AMBIGUOUS');
    const after = await db.order.count({ where: { userId: user.id } });
    expect(after).toBe(before);
  });

  it('single DISABLED match → ZONE_INACTIVE, order rejected', async () => {
    await mkZone({ city: 'مدينة-ر1-ج', area: null, fee: 15, isActive: false });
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
            address: { fullName: 't', phone: '0910000000', city: 'مدينة-ر1-ج', streetAddress: 's' },
          },
        })
      )
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ZONE_INACTIVE');
  });

  it('§3 fail-closed: ezonepay rejected while gateway disabled — order NOT created', async () => {
    await mkZone({ city: 'مدينة-ر1-د', area: null, fee: 15 });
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
            paymentMethod: 'ezonepay',
            address: { fullName: 't', phone: '0910000000', city: 'مدينة-ر1-د', streetAddress: 's' },
          },
        })
      )
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('EZPAY_DISABLED');
    const after = await db.order.count({ where: { userId: user.id } });
    expect(after).toBe(before);
  });
});

// ═══════════════════════════════════════════════════════════════════
// SEC-01 — contact route
// ═══════════════════════════════════════════════════════════════════
describe('SEC-01 contact route', () => {
  it('GET without session → 401 (PII no longer public)', async () => {
    const res = await json(await contactGet(req('/api/contact')));
    expect(res.status).toBe(401);
  });

  it('GET with customer session → 403 (admin only)', async () => {
    const customer = await mkUser();
    const cookie = `session_token=${await mkToken(customer)}`;
    const res = await json(await contactGet(req('/api/contact', { cookie })));
    expect(res.status).toBe(403);
  });

  it('GET with admin session → 200; POST stays public (201 path)', async () => {
    const get = await json(await contactGet(req('/api/contact', { cookie: adminCookie })));
    expect(get.status).toBe(200);

    const post = await json(
      await contactPost(
        req('/api/contact', {
          method: 'POST',
          body: { name: 'عميل', phone: '0910000000', message: 'مرحباً' },
        })
      )
    );
    expect(post.status).toBe(200); // public submission stays public
  });
});

// ═══════════════════════════════════════════════════════════════════
// SEC-02 — delivery-zones/[id] admin gate + fee>0 guard
// ═══════════════════════════════════════════════════════════════════
describe('SEC-02 delivery-zones [id]', () => {
  it('PUT/DELETE without session → 401', async () => {
    const z = await mkZone({ city: 'مدينة-ر1-هـ', fee: 15 });
    const put = await json(
      await zonePut(req(`/api/delivery-zones/${z.id}`, { method: 'PUT', body: { fee: 11 } }), {
        params: Promise.resolve({ id: z.id }),
      })
    );
    expect(put.status).toBe(401);

    const del = await json(
      await zoneDelete(req(`/api/delivery-zones/${z.id}`, { method: 'DELETE' }), {
        params: Promise.resolve({ id: z.id }),
      })
    );
    expect(del.status).toBe(401);
  });

  it('admin PUT fee=0 → 400 FEE_CONFLICT (§3 no free delivery); fee=11 → 200', async () => {
    const z = await mkZone({ city: 'مدينة-ر1-و', fee: 15 });

    const bad = await json(
      await zonePut(
        req(`/api/delivery-zones/${z.id}`, { method: 'PUT', cookie: adminCookie, body: { fee: 0 } }),
        { params: Promise.resolve({ id: z.id }) }
      )
    );
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('FEE_CONFLICT');

    const good = await json(
      await zonePut(
        req(`/api/delivery-zones/${z.id}`, { method: 'PUT', cookie: adminCookie, body: { fee: 11 } }),
        { params: Promise.resolve({ id: z.id }) }
      )
    );
    expect(good.status).toBe(200);
  });

  it('admin DELETE → 200 and zone is gone', async () => {
    const z = await mkZone({ city: 'مدينة-ر1-ز', fee: 15 });
    const res = await json(
      await zoneDelete(req(`/api/delivery-zones/${z.id}`, { method: 'DELETE', cookie: adminCookie }), {
        params: Promise.resolve({ id: z.id }),
      })
    );
    expect(res.status).toBe(200);
    expect(await db.deliveryZone.findUnique({ where: { id: z.id } })).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════
// SEC-03 — PATCH cancel CAS (concurrent double-cancel race)
// ═══════════════════════════════════════════════════════════════════
describe('SEC-03 orders/[id] PATCH — single release under race', () => {
  it('two concurrent cancels → exactly ONE winner; stock/coupon/loyalty released once', async () => {
    await mkZone({ city: 'مدينة-ر1-ح', area: null, fee: 15 });
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10, 100); // 100 LYD → 10 loyalty points

    // Coupon consumed by the order (usageCount 0 → 1 inside the route).
    const coupon = await db.coupon.create({
      data: {
        code: uniq('R1C'),
        descriptionAr: 'كوبون اختبار',
        descriptionEn: 'Test coupon',
        type: 'fixed',
        value: 10,
        minOrder: 0,
        usageLimit: 10,
        usageCount: 0,
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        isActive: true,
      },
    });

    const created = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            items: [{ productId: product.id, quantity: 2 }],
            paymentMethod: 'cod',
            couponCode: coupon.code,
            address: { fullName: 't', phone: '0910000000', city: 'مدينة-ر1-ح', streetAddress: 's' },
          },
        })
      )
    );
    expect(created.status).toBe(201);
    const orderId = created.body.order.id;

    // Pre-state: stock reserved + points earned + coupon consumed.
    const p0 = await db.product.findUnique({ where: { id: product.id }, select: { reservedStock: true } });
    expect(p0?.reservedStock).toBe(2);
    const u0 = await db.user.findUnique({ where: { id: user.id }, select: { loyaltyPoints: true } });
    const c0 = await db.coupon.findUnique({ where: { id: coupon.id }, select: { usageCount: true } });
    expect(c0?.usageCount).toBe(1);

    // ── THE RACE: two concurrent PATCH cancels on the same order ──
    const call = async () =>
      json(
        await cancelPatch(req(`/api/orders/${orderId}`, { method: 'PATCH', cookie, body: { reason: 'r' } }), {
          params: Promise.resolve({ id: orderId }),
        })
      );
    const [a, b] = await Promise.all([call(), call()]);

    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(200); // exactly one winner
    expect([409, 400]).toContain(statuses[1]); // loser rejected, truthfully

    // Stock released EXACTLY once (not negative).
    const p1 = await db.product.findUnique({ where: { id: product.id }, select: { reservedStock: true } });
    expect(p1?.reservedStock).toBe(0);
    const movements = await db.inventoryMovement.count({ where: { productId: product.id, type: 'release' } });
    expect(movements).toBe(1);

    // Coupon decremented EXACTLY once (never negative).
    const c1 = await db.coupon.findUnique({ where: { id: coupon.id }, select: { usageCount: true } });
    expect(c1?.usageCount).toBe(0);

    // Loyalty refunded EXACTLY once.
    const u1 = await db.user.findUnique({ where: { id: user.id }, select: { loyaltyPoints: true } });
    expect(Number(u1?.loyaltyPoints)).toBe(0);
    const earns = await db.loyaltyTransaction.count({ where: { userId: user.id, type: 'expire' } });
    expect(earns).toBe(1);

    // Exactly one cancelled status-log entry.
    const logs = await db.orderStatusLog.count({ where: { orderId, status: 'cancelled' } });
    expect(logs).toBe(1);
  }, 20000);

  it('sequential second cancel → 409/400 (pre-check fast-fail), no double release', async () => {
    await mkZone({ city: 'مدينة-ر1-ط', area: null, fee: 15 });
    const user = await mkUser();
    const cookie = `session_token=${await mkToken(user)}`;
    const product = await mkProduct(catId, 10);

    const created = await json(
      await createOrder(
        req('/api/orders', {
          method: 'POST',
          cookie,
          body: {
            items: [{ productId: product.id, quantity: 1 }],
            paymentMethod: 'cod',
            address: { fullName: 't', phone: '0910000000', city: 'مدينة-ر1-ط', streetAddress: 's' },
          },
        })
      )
    );
    const orderId = created.body.order.id;

    const first = await json(
      await cancelPatch(req(`/api/orders/${orderId}`, { method: 'PATCH', cookie }), {
        params: Promise.resolve({ id: orderId }),
      })
    );
    expect(first.status).toBe(200);

    const second = await json(
      await cancelPatch(req(`/api/orders/${orderId}`, { method: 'PATCH', cookie }), {
        params: Promise.resolve({ id: orderId }),
      })
    );
    expect([400, 409]).toContain(second.status);
    expect(second.status).not.toBe(200);

    const p = await db.product.findUnique({ where: { id: product.id }, select: { reservedStock: true } });
    expect(p?.reservedStock).toBe(0);
  }, 20000);
});

// ═══════════════════════════════════════════════════════════════════
// admin/seed — §6 six items
// ═══════════════════════════════════════════════════════════════════
describe('admin/seed — six authorized items', () => {
  it('flag OFF (fail-closed) → 403, nothing written', async () => {
    const prev = process.env.ADMIN_SEED_ENABLED;
    process.env.ADMIN_SEED_ENABLED = 'false';
    try {
      const ordersBefore = await db.order.count();
      const res = await json(
        await adminSeedPost(req('/api/admin/seed', { method: 'POST', cookie: adminCookie }))
      );
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('ADMIN_SEED_DISABLED');
      expect(await db.order.count()).toBe(ordersBefore);
    } finally {
      process.env.ADMIN_SEED_ENABLED = prev;
    }
  });

  it('non-admin caller → 403 even with flag ON', async () => {
    const customer = await mkUser();
    const cookie = `session_token=${await mkToken(customer)}`;
    const res = await json(
      await adminSeedPost(req('/api/admin/seed', { method: 'POST', cookie }))
    );
    // requireAdmin: valid session but wrong role → 403 Forbidden.
    expect(res.status).toBe(403);
  });

  it('flag ON + admin → fees ONLY from the shared unit; run log + lineage; single transaction', async () => {
    // Price table for the test: unique city so other fixtures don't interfere.
    const z = await mkZone({ city: 'مدينة-ر1-بذ', area: null, fee: 13 });
    const customer = await mkUser();
    await db.address.create({
      data: {
        userId: customer.id,
        label: 'منزل',
        address: 'شارع الاختبار',
        city: 'مدينة-ر1-بذ',
        area: null,
        isDefault: true,
      },
    });

    const res = await json(
      await adminSeedPost(req('/api/admin/seed', { method: 'POST', cookie: adminCookie }))
    );

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.runLog.operator).toBe(admin.id); // verified session identity
    expect(res.body.runLog.accepted).toBeGreaterThan(0);
    expect(res.body.lineage.length).toBe(res.body.runLog.accepted);

    // Every accepted order carries a real, strictly-positive fee from the
    // shared unit — NEVER a subtotal>200→0 free delivery, never a
    // hardcoded 15. Other customers resolve their own test-city zones
    // (also via the shared unit); MY customer must resolve zone z @ 13.
    expect(res.body.lineage.length).toBeGreaterThan(0);
    for (const item of res.body.lineage) {
      expect(item.fee).toBeGreaterThan(0); // §3 no free delivery
      expect(item.source).toBe('shared-fee-unit');
      expect(item.zoneId).toBeTruthy();
      expect(item.operator).toBe(admin.id);
      const order = await db.order.findUnique({ where: { orderNumber: item.orderNumber } });
      expect(order).not.toBeNull();
      expect(Number(order!.deliveryFee)).toBe(item.fee); // persisted fee == adjudicated fee
      expect(order!.paymentMethod).toBe('cod'); // §3 COD only
      expect(order!.notes).toContain('[admin-seed]');
    }
    const mine = res.body.lineage.filter((i: { userId: string }) => i.userId === customer.id);
    expect(mine.length).toBeGreaterThan(0);
    for (const m of mine) {
      expect(m.fee).toBe(13); // my customer's city → zone z price only
      expect(m.zoneId).toBe(z.id);
      expect(m.city).toBe('مدينة-ر1-بذ');
    }

    // Rejected items (customers without a resolvable address) are counted
    // — never silently forced through with a fallback fee.
    expect(Array.isArray(res.body.rejectedItems)).toBe(true);

    // The run log is persisted with operator + counts.
    const runLog = await db.auditLog.findFirst({ where: { action: 'ADMIN_SEED_RUN' } });
    expect(runLog).not.toBeNull();
    expect(runLog!.userId).toBe(admin.id);
    const parsed = JSON.parse(String(runLog!.details));
    expect(parsed.operator).toBe(admin.id);
    expect(parsed.accepted).toBe(res.body.runLog.accepted);
    expect(parsed.feeSource).toBe('shared-fee-unit');
  }, 20000);

  it('customer address in an unknown city → order REJECTED (counted), no fee exemption', async () => {
    const customer = await mkUser();
    await db.address.create({
      data: {
        userId: customer.id,
        label: 'منزل',
        address: 'شارع مجهول',
        city: 'مدينة-غير-موجودة-ر1',
        area: null,
        isDefault: true,
      },
    });

    const res = await json(
      await adminSeedPost(req('/api/admin/seed', { method: 'POST', cookie: adminCookie }))
    );
    expect(res.status).toBe(200);
    const rejected = res.body.rejectedItems.find(
      (r: { userId: string }) => r.userId === customer.id
    );
    expect(rejected).toBeDefined();
    expect(rejected.code).toBe('ZONE_NOT_FOUND');
    // No order was created for that customer with any fallback fee.
    const orders = await db.order.findMany({ where: { userId: customer.id } });
    expect(orders.length).toBe(0);
  }, 20000);
});
