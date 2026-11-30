import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

// ─────────────────────────────────────────────────────────────
// Fully isolated SQLite database: a throwaway file inside a fresh
// OS temp directory. The project database (prisma/dev.db) is never used.
//
// Environment is configured BEFORE any module that can create a Prisma
// client is imported. The route, db client and payment helper are therefore
// loaded with dynamic imports inside beforeAll.
// ─────────────────────────────────────────────────────────────
// NOTE: SQLite serializes writers. Passing these tests does not prove
// PostgreSQL READ COMMITTED behavior; that remains unverified.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nabdh-wallet02b-'));
const dbPath = path.join(tempDir, 'wallet02b.db');
const dbUrl = `file:${dbPath.replace(/\\/g, '/')}`;

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalSupabaseUrl = process.env.SUPABASE_DATABASE_URL;

const { mockRequireAdmin } = vi.hoisted(() => ({ mockRequireAdmin: vi.fn() }));

vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mockRequireAdmin,
  requireAuth: vi.fn(),
}));

let PATCH!: typeof import('../route').PATCH;
let db!: typeof import('@/lib/db').db;
let refundPayment!: typeof import('@/lib/payment').refundPayment;

const projectDbPath = path.resolve(process.cwd(), 'prisma', 'dev.db');

function projectDbFingerprint(): string | null {
  if (!fs.existsSync(projectDbPath)) return null;
  const stat = fs.statSync(projectDbPath);
  return `${stat.size}:${stat.mtimeMs}`;
}

function request(body: unknown, id: string) {
  return new NextRequest(`http://localhost/api/payment/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function patch(id: string, body: unknown) {
  return PATCH(request(body, id), { params: Promise.resolve({ id }) });
}

function sqliteHeader(filePath: string): string {
  return fs.readFileSync(filePath).subarray(0, 16).toString('utf8');
}

let projectDbBefore: string | null = null;
let pushOutput = '';

beforeAll(async () => {
  // Refuse to run if a remote PostgreSQL database is configured. We must
  // never risk writing to Supabase from an integration test.
  if (originalSupabaseUrl) {
    // The temp directory was created at module load; remove it before
    // refusing so a skipped suite does not leave files behind.
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error(
      'Refusing to run WALLET-02B integration tests: SUPABASE_DATABASE_URL is set. ' +
        'These tests require an isolated SQLite file and will not touch a remote database.'
    );
  }

  const resolvedTemp = path.resolve(dbPath);
  const resolvedProject = path.resolve(projectDbPath);
  if (resolvedTemp === resolvedProject) {
    throw new Error('Refusing to run: the temporary SQLite path resolves to prisma/dev.db.');
  }

  projectDbBefore = projectDbFingerprint();

  // Configure the environment before importing anything that reads it.
  process.env.DATABASE_URL = dbUrl;
  delete process.env.SUPABASE_DATABASE_URL;

  if (fs.existsSync(dbPath)) {
    throw new Error(`Refusing to run: temporary database already exists at ${dbPath}`);
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: dbUrl };
  delete childEnv.SUPABASE_DATABASE_URL;

  const prismaCli = path.resolve(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
  pushOutput = execFileSync(
    process.execPath,
    [prismaCli, 'db', 'push', '--schema', 'prisma/schema.prisma', '--skip-generate'],
    {
      cwd: process.cwd(),
      env: childEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180_000,
    }
  );

  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `Isolated SQLite database was not created at ${dbPath}. Prisma output:\n${pushOutput}`
    );
  }

  if (sqliteHeader(dbPath) !== 'SQLite format 3\u0000') {
    throw new Error(`Refusing to run: ${dbPath} is not a SQLite database file.`);
  }

  // Import only after DATABASE_URL points at the temporary file.
  ({ PATCH } = await import('../route'));
  ({ db } = await import('@/lib/db'));
  ({ refundPayment } = await import('@/lib/payment'));

  // Prove the live Prisma client is attached to the temporary file, not to
  // prisma/dev.db or a remote database.
  const databases = await db.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`;
  const main = databases.find((row) => row.name === 'main');
  if (!main?.file || path.resolve(main.file) !== resolvedTemp) {
    throw new Error(
      `Prisma client is not connected to the isolated SQLite file. ` +
        `PRAGMA database_list = ${JSON.stringify(databases)}`
    );
  }

  if (projectDbFingerprint() !== projectDbBefore) {
    throw new Error('prisma/dev.db changed while preparing the isolated test database');
  }

  mockRequireAdmin.mockResolvedValue(null);
  // Sanity check: the client is connected to the isolated database and has schema.
  await db.user.count();
}, 180_000);

afterAll(async () => {
  try {
    if (db) await db.$disconnect();
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } finally {
      // Always restore the original environment, even if disconnecting or
      // deleting the temporary directory fails.
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;

      if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_DATABASE_URL;
      else process.env.SUPABASE_DATABASE_URL = originalSupabaseUrl;
    }
  }

  // Verification runs after cleanup and environment restoration, so a failure
  // here cannot leave the process pointing at the temporary database.
  if (projectDbBefore !== null && projectDbFingerprint() !== projectDbBefore) {
    throw new Error('prisma/dev.db changed during the integration suite');
  }
});

describe('WALLET-02B-REV3 atomicity evidence (real SQLite)', () => {
  it('R0 — the Prisma client uses only the isolated temporary SQLite file', async () => {
    const databases = await db.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`;
    const main = databases.find((row) => row.name === 'main');

    expect(main?.file).toBeTruthy();
    expect(path.resolve(main!.file)).toBe(path.resolve(dbPath));
    expect(path.resolve(main!.file)).not.toBe(path.resolve(projectDbPath));
    expect(sqliteHeader(dbPath)).toBe('SQLite format 3\u0000');
    expect(fs.existsSync(tempDir)).toBe(true);
  });

  it('R1 — rolls back the payment update when the order update fails (approve)', async () => {
    const txn = await db.paymentTransaction.create({
      data: {
        userId: 'ghost-user-r1',
        amount: 50,
        currency: 'LYD',
        method: 'bank_transfer',
        status: 'pending',
        // No foreign key on PaymentTransaction.orderId: this forces the order
        // claim to match zero rows after the payment claim already ran.
        orderId: 'ghost-order-r1',
      },
    });

    const response = await patch(txn.id, { action: 'approve' });

    expect(response.status).toBe(500);

    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('pending');
    expect(after?.paidAt).toBeNull();

    const orderCount = await db.order.count({ where: { id: 'ghost-order-r1' } });
    expect(orderCount).toBe(0);
  }, 60_000);

  it('R2 — rolls back the refund when the wallet credit fails', async () => {
    const txn = await db.paymentTransaction.create({
      data: {
        userId: 'ghost-user-r2',
        amount: 25,
        currency: 'LYD',
        method: 'wallet',
        status: 'completed',
      },
    });

    const walletBefore = await db.walletTransaction.count({
      where: { userId: 'ghost-user-r2' },
    });

    const response = await patch(txn.id, { action: 'refund', reason: 'R2 rollback proof' });

    expect(response.status).toBe(500);

    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('completed');
    expect(after?.refundedAt).toBeNull();
    expect(after?.refundReason).toBeNull();

    const walletAfter = await db.walletTransaction.count({
      where: { userId: 'ghost-user-r2' },
    });
    expect(walletAfter).toBe(walletBefore);
    expect(walletAfter).toBe(0);
  }, 60_000);

  it('R3 — credits a wallet refund exactly once under concurrent calls', async () => {
    const user = await db.user.create({
      data: {
        phone: `+2189${Date.now()}${Math.floor(Math.random() * 1000)}`,
        walletBalance: 100,
      },
    });
    const txn = await db.paymentTransaction.create({
      data: {
        userId: user.id,
        amount: 25,
        currency: 'LYD',
        method: 'wallet',
        status: 'completed',
      },
    });

    const results = await Promise.allSettled([
      refundPayment(txn.id, 'R3 concurrent A'),
      refundPayment(txn.id, 'R3 concurrent B'),
    ]);

    const successes = results.filter(
      (result) => result.status === 'fulfilled' && result.value.success
    );
    expect(successes).toHaveLength(1);

    const updatedUser = await db.user.findUnique({ where: { id: user.id } });
    expect(Number(updatedUser?.walletBalance)).toBe(125);

    const refundRows = await db.walletTransaction.findMany({
      where: { userId: user.id, type: 'refund' },
    });
    expect(refundRows).toHaveLength(1);
    expect(Number(refundRows[0].amount)).toBe(25);

    const finalTxn = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(finalTxn?.status).toBe('refunded');
  }, 60_000);

  it('R4 — the reject claim predicate refuses a transaction that became completed', async () => {
    // Predicate-level evidence: this exercises the exact WHERE clause the
    // route uses, not an end-to-end interleaving inside PATCH.
    const txn = await db.paymentTransaction.create({
      data: {
        userId: 'ghost-user-r4',
        amount: 10,
        currency: 'LYD',
        method: 'wallet',
        status: 'pending',
      },
    });

    // Simulate another request completing the payment after the route's read.
    await db.paymentTransaction.update({ where: { id: txn.id }, data: { status: 'completed' } });

    const claim = await db.paymentTransaction.updateMany({
      where: { id: txn.id, status: { in: ['pending', 'processing'] } },
      data: { status: 'cancelled' },
    });

    expect(claim.count).toBe(0);
    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('completed');
  }, 60_000);

  it('R4b — PATCH reject returns 409 when the transaction is already completed (early check)', async () => {
    const txn = await db.paymentTransaction.create({
      data: {
        userId: 'ghost-user-r4b',
        amount: 10,
        currency: 'LYD',
        method: 'wallet',
        status: 'pending',
      },
    });
    await db.paymentTransaction.update({ where: { id: txn.id }, data: { status: 'completed' } });

    const response = await patch(txn.id, { action: 'reject' });

    expect(response.status).toBe(409);
    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('completed');
  }, 60_000);

  it('R5 — the generic claim predicate refuses a transaction that changed before the write', async () => {
    // Predicate-level evidence: this exercises the exact WHERE clause the
    // route uses, not an end-to-end interleaving inside PATCH.
    const txn = await db.paymentTransaction.create({
      data: {
        userId: 'ghost-user-r5',
        amount: 10,
        currency: 'LYD',
        method: 'wallet',
        status: 'pending',
      },
    });

    // Simulate another request failing the payment after the route's read.
    await db.paymentTransaction.update({ where: { id: txn.id }, data: { status: 'failed' } });

    const claim = await db.paymentTransaction.updateMany({
      where: { id: txn.id, status: 'pending' },
      data: { status: 'processing' },
    });

    expect(claim.count).toBe(0);
    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('failed');
  }, 60_000);

  it('R5b — PATCH generic returns 409 for failed → processing (early matrix check)', async () => {
    const txn = await db.paymentTransaction.create({
      data: {
        userId: 'ghost-user-r5b',
        amount: 10,
        currency: 'LYD',
        method: 'wallet',
        status: 'failed',
      },
    });

    const response = await patch(txn.id, { status: 'processing' });

    expect(response.status).toBe(409);
    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('failed');
  }, 60_000);

  it('R6 — a refunded transaction cannot be overridden by reject or generic', async () => {
    const user = await db.user.create({
      data: {
        phone: `+2189${Date.now()}${Math.floor(Math.random() * 1000)}`,
        walletBalance: 100,
      },
    });
    const txn = await db.paymentTransaction.create({
      data: {
        userId: user.id,
        amount: 25,
        currency: 'LYD',
        method: 'wallet',
        status: 'completed',
      },
    });

    const refund = await refundPayment(txn.id, 'R6 terminal proof');
    expect(refund.success).toBe(true);

    const rejectResponse = await patch(txn.id, { action: 'reject' });
    expect(rejectResponse.status).toBe(409);

    const genericResponse = await patch(txn.id, { status: 'failed' });
    expect(genericResponse.status).toBe(409);

    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('refunded');
    expect(after?.refundedAt).not.toBeNull();

    const refundRows = await db.walletTransaction.findMany({
      where: { userId: user.id, type: 'refund' },
    });
    expect(refundRows).toHaveLength(1);

    const updatedUser = await db.user.findUnique({ where: { id: user.id } });
    expect(Number(updatedUser?.walletBalance)).toBe(125);
  }, 60_000);

  it('R7 — approve rolls back when the linked order is already refunded', async () => {
    const user = await db.user.create({
      data: {
        phone: `+2189${Date.now()}${Math.floor(Math.random() * 1000)}`,
      },
    });
    const order = await db.order.create({
      data: {
        userId: user.id,
        orderNumber: `ORD-R7-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        paymentStatus: 'refunded',
        subtotal: 50,
        total: 50,
      },
    });
    const txn = await db.paymentTransaction.create({
      data: {
        userId: user.id,
        amount: 50,
        currency: 'LYD',
        method: 'bank_transfer',
        status: 'pending',
        orderId: order.id,
      },
    });

    const response = await patch(txn.id, { action: 'approve' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/already refunded/);

    const afterTxn = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(afterTxn?.status).toBe('pending');
    expect(afterTxn?.paidAt).toBeNull();

    const afterOrder = await db.order.findUnique({ where: { id: order.id } });
    expect(afterOrder?.paymentStatus).toBe('refunded');
  }, 60_000);

  it('R8 — generic failed rolls back instead of downgrading a refunded order', async () => {
    const user = await db.user.create({
      data: {
        phone: `+2189${Date.now()}${Math.floor(Math.random() * 1000)}`,
      },
    });
    const order = await db.order.create({
      data: {
        userId: user.id,
        orderNumber: `ORD-R8-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        paymentStatus: 'refunded',
        subtotal: 20,
        total: 20,
      },
    });
    const txn = await db.paymentTransaction.create({
      data: {
        userId: user.id,
        amount: 20,
        currency: 'LYD',
        method: 'wallet',
        status: 'pending',
        orderId: order.id,
      },
    });

    const response = await patch(txn.id, { status: 'failed' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/already refunded/);

    // The payment transition must not be committed on its own: the whole
    // transaction rolls back and the order keeps its refunded state.
    const afterTxn = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(afterTxn?.status).toBe('pending');
    const afterOrder = await db.order.findUnique({ where: { id: order.id } });
    expect(afterOrder?.paymentStatus).toBe('refunded');
  }, 60_000);

  it('R9 — self-transitions are no-ops with no database write', async () => {
    for (const status of ['pending', 'processing', 'failed'] as const) {
      const txn = await db.paymentTransaction.create({
        data: {
          userId: `ghost-user-r9-${status}`,
          amount: 10,
          currency: 'LYD',
          method: 'wallet',
          status,
          metadata: JSON.stringify({ r9: status }),
        },
      });
      const before = await db.paymentTransaction.findUnique({ where: { id: txn.id } });

      const response = await patch(txn.id, { status });

      expect(response.status).toBe(200);
      const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
      expect(after?.status).toBe(status);
      expect(after?.metadata).toBe(before?.metadata);
      // @updatedAt changes on every write, so an unchanged timestamp proves
      // the no-op path did not touch the row.
      expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
    }
  }, 60_000);

  it('R10 — generic failed rolls back when the linked order is missing', async () => {
    const txn = await db.paymentTransaction.create({
      data: {
        userId: 'ghost-user-r10',
        amount: 10,
        currency: 'LYD',
        method: 'wallet',
        status: 'pending',
        // No foreign key on PaymentTransaction.orderId, so the refunded-safe
        // order claim matches zero rows and the in-transaction read finds no
        // order.
        orderId: 'ghost-order-r10',
      },
    });

    const response = await patch(txn.id, { status: 'failed' });

    expect(response.status).toBe(500);

    const after = await db.paymentTransaction.findUnique({ where: { id: txn.id } });
    expect(after?.status).toBe('pending');
    expect(await db.order.count({ where: { id: 'ghost-order-r10' } })).toBe(0);
  }, 60_000);
});
