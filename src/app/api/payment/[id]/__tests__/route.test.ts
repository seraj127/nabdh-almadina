import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDb, mockTx, mockRequireAdmin, mockRefundPayment } = vi.hoisted(() => {
  const mockTx = {
    paymentTransaction: {
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
    },
    order: {
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
    },
  };

  const mockDb = {
    paymentTransaction: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    order: {
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    walletTransaction: {
      create: vi.fn(),
    },
    $transaction: vi.fn(),
  };

  return {
    mockDb,
    mockTx,
    mockRequireAdmin: vi.fn(),
    mockRefundPayment: vi.fn(),
  };
});

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mockRequireAdmin,
  requireAuth: vi.fn(),
}));
vi.mock('@/lib/payment', () => ({ refundPayment: mockRefundPayment }));

import { NextRequest, NextResponse } from 'next/server';
import { PATCH } from '../route';

type Overrides = Record<string, unknown>;

function transaction(overrides: Overrides = {}) {
  return {
    id: 'transaction-1',
    orderId: 'order-1',
    userId: 'user-1',
    amount: 25,
    currency: 'LYD',
    method: 'wallet',
    status: 'completed',
    metadata: null,
    ...overrides,
  };
}

function request(body: unknown) {
  return new NextRequest('http://localhost/api/payment/transaction-1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function patch(body: unknown, id = 'transaction-1') {
  return PATCH(request(body), { params: Promise.resolve({ id }) });
}

function expectNoWrites() {
  expect(mockDb.paymentTransaction.update).not.toHaveBeenCalled();
  expect(mockDb.paymentTransaction.updateMany).not.toHaveBeenCalled();
  expect(mockDb.order.update).not.toHaveBeenCalled();
  expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  expect(mockTx.paymentTransaction.update).not.toHaveBeenCalled();
  expect(mockTx.paymentTransaction.updateMany).not.toHaveBeenCalled();
  expect(mockTx.order.update).not.toHaveBeenCalled();
  expect(mockTx.order.updateMany).not.toHaveBeenCalled();
  expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
}

// A losing claim is still a write attempt; it must never touch the order or
// the wallet, and it must never produce a success response.
function expectNoSideEffectsAfterClaim() {
  expect(mockTx.order.update).not.toHaveBeenCalled();
  expect(mockTx.order.updateMany).not.toHaveBeenCalled();
  expect(mockDb.order.update).not.toHaveBeenCalled();
  expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireAdmin.mockResolvedValue(null);
  mockDb.$transaction.mockImplementation(
    async (callback: (tx: typeof mockTx) => Promise<unknown>) => callback(mockTx)
  );
  mockDb.paymentTransaction.findUnique.mockResolvedValue(transaction());
  mockDb.paymentTransaction.update.mockImplementation(
    async ({ data }: { data: Overrides }) => transaction(data)
  );
  mockDb.paymentTransaction.updateMany.mockResolvedValue({ count: 1 });
  mockDb.order.update.mockResolvedValue({});
  mockDb.order.updateMany.mockResolvedValue({ count: 1 });
  mockTx.paymentTransaction.update.mockImplementation(
    async ({ data }: { data: Overrides }) => transaction(data)
  );
  mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 1 });
  mockTx.paymentTransaction.findUnique.mockResolvedValue(transaction());
  mockTx.order.update.mockResolvedValue({});
  mockTx.order.updateMany.mockResolvedValue({ count: 1 });
  mockTx.order.findUnique.mockResolvedValue({ paymentStatus: 'pending' });
  mockRefundPayment.mockResolvedValue({
    success: true,
    transactionId: 'transaction-1',
    status: 'refunded',
  });
});

// ═══════════════════════════════════════════════════════════
// Refund path
// ═══════════════════════════════════════════════════════════
describe('PATCH /api/payment/[id] — refund', () => {
  it('returns conflict when a refund is no longer eligible', async () => {
    mockRefundPayment.mockResolvedValue({
      success: false,
      transactionId: 'transaction-1',
      status: 'failed',
      error: 'Payment has already been refunded or is no longer refundable',
    });

    const response = await patch({ action: 'refund', reason: 'Idempotency test' });

    expect(response.status).toBe(409);
    expect(mockRefundPayment).toHaveBeenCalledWith('transaction-1', 'Idempotency test');
    expectNoWrites();
  });

  it('performs refunds through refundPayment only', async () => {
    const response = await patch({ action: 'refund', reason: 'Customer request' });

    expect(response.status).toBe(200);
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(mockRefundPayment).toHaveBeenCalledWith('transaction-1', 'Customer request');
    expectNoWrites();
  });

  it('rejects a refund without a reason before touching the database', async () => {
    const response = await patch({ action: 'refund' });

    expect(response.status).toBe(400);
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(mockDb.paymentTransaction.findUnique).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it('accepts the consistent refund/refunded pair', async () => {
    const response = await patch({ action: 'refund', status: 'refunded', reason: 'Pair' });

    expect(response.status).toBe(200);
    expect(mockRefundPayment).toHaveBeenCalledWith('transaction-1', 'Pair');
    expectNoWrites();
  });
});

// ═══════════════════════════════════════════════════════════
// Refunded is terminal
// ═══════════════════════════════════════════════════════════
describe('PATCH /api/payment/[id] — refunded terminal state', () => {
  beforeEach(() => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(transaction({ status: 'refunded' }));
  });

  it('rejects status=refunded on an already refunded transaction', async () => {
    const response = await patch({ status: 'refunded', reason: 'bypass attempt' });
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toMatch(/final/);
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('rejects status=completed after refunded', async () => {
    const response = await patch({ status: 'completed' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/final/);
    expectNoWrites();
  });

  it('rejects status=pending after refunded', async () => {
    const response = await patch({ status: 'pending' });

    expect(response.status).toBe(409);
    expectNoWrites();
  });

  it('rejects action=approve after refunded', async () => {
    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/final/);
    expectNoWrites();
  });

  it('rejects action=reject after refunded', async () => {
    const response = await patch({ action: 'reject' });

    expect(response.status).toBe(409);
    expectNoWrites();
  });

  it('never creates a wallet transaction on a rejected refunded request', async () => {
    await patch({ status: 'refunded' });
    await patch({ status: 'completed' });

    expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════
// Conflicting action/status
// ═══════════════════════════════════════════════════════════
describe('PATCH /api/payment/[id] — conflicting action/status', () => {
  it.each([
    ['approve', 'refunded'],
    ['approve', 'cancelled'],
    ['approve', 'failed'],
    ['reject', 'completed'],
    ['reject', 'pending'],
    ['reject', 'processing'],
    ['refund', 'completed'],
    ['refund', 'pending'],
    ['refund', 'failed'],
  ])('rejects action=%s with status=%s before database access', async (action, status) => {
    const response = await patch({ action, status, reason: 'conflict' });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Conflicting/);
    expect(mockDb.paymentTransaction.findUnique).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it('rejects an unknown action before database access', async () => {
    const response = await patch({ action: 'delete' });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Invalid action/);
    expect(mockDb.paymentTransaction.findUnique).not.toHaveBeenCalled();
  });

  it('rejects an unknown status before database access', async () => {
    const response = await patch({ status: 'bogus' });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Invalid status/);
    expect(mockDb.paymentTransaction.findUnique).not.toHaveBeenCalled();
  });

  it('rejects an empty body before database access', async () => {
    const response = await patch({});

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Action or status is required/);
    expect(mockDb.paymentTransaction.findUnique).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════
// Approve
// ═══════════════════════════════════════════════════════════
describe('PATCH /api/payment/[id] — approve', () => {
  beforeEach(() => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ method: 'bank_transfer', status: 'pending' })
    );
  });

  it('approves a pending bank transfer inside one transaction', async () => {
    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(200);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'transaction-1', status: 'pending' } })
    );
    expect(mockTx.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order-1', paymentStatus: { not: 'refunded' } },
      data: { paymentStatus: 'paid' },
    });
    expect(mockDb.paymentTransaction.update).not.toHaveBeenCalled();
    expect(mockTx.order.update).not.toHaveBeenCalled();
    expect(mockDb.order.update).not.toHaveBeenCalled();
  });

  it('accepts status=completed as the documented approve alias', async () => {
    const response = await patch({ status: 'completed' });

    expect(response.status).toBe(200);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
    expect(mockTx.order.updateMany).toHaveBeenCalledTimes(1);
  });

  it('rejects approval of a non-bank transaction', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ method: 'wallet', status: 'pending' })
    );

    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/pending bank transfers/);
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('rejects approval when the transaction is not pending', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ method: 'bank_transfer', status: 'processing' })
    );

    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(409);
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('returns conflict when the conditional claim loses the race', async () => {
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 0 });

    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/no longer approvable/);
    expectNoSideEffectsAfterClaim();
  });

  it('returns 409 and does not resurrect an order that is already refunded', async () => {
    // The payment claim wins, but the order claim matches zero rows and the
    // in-transaction read reports a refunded order. The route throws so the
    // payment claim is rolled back (proven against real SQLite by R7).
    mockTx.order.updateMany.mockResolvedValue({ count: 0 });
    mockTx.order.findUnique.mockResolvedValue({ paymentStatus: 'refunded' });

    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/already refunded/);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
    expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('returns 500 and rolls back when the linked order is missing', async () => {
    mockTx.order.updateMany.mockResolvedValue({ count: 0 });
    mockTx.order.findUnique.mockResolvedValue(null);

    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(500);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
    expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  });

  it('returns 500 when the order update fails inside the transaction', async () => {
    // Mock-level evidence only: this proves the route surfaces the failure and
    // keeps both writes on the transaction client. Real rollback is proven by
    // the SQLite integration suite (R1).
    mockTx.order.updateMany.mockRejectedValue(new Error('order update failed'));

    const response = await patch({ action: 'approve' });

    expect(response.status).toBe(500);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════
// Reject
// ═══════════════════════════════════════════════════════════
describe('PATCH /api/payment/[id] — reject', () => {
  it('rejects a pending payment with a conditional claim', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ method: 'bank_transfer', status: 'pending' })
    );

    const response = await patch({ action: 'reject', reason: 'No receipt' });

    expect(response.status).toBe(200);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'transaction-1', status: { in: ['pending', 'processing'] } },
      data: expect.objectContaining({ status: 'cancelled' }),
    });
    expect(mockDb.paymentTransaction.update).not.toHaveBeenCalled();
    expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('rejects a processing payment', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'processing' })
    );

    const response = await patch({ action: 'reject' });

    expect(response.status).toBe(200);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
  });

  it('accepts status=cancelled as the documented reject alias', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );

    const response = await patch({ status: 'cancelled' });

    expect(response.status).toBe(200);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
  });

  it('rejects a completed payment', async () => {
    const response = await patch({ action: 'reject' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/pending or processing/);
    expectNoWrites();
  });

  it('rejects a cancelled payment', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'cancelled' })
    );

    const response = await patch({ action: 'reject' });

    expect(response.status).toBe(409);
    expectNoWrites();
  });

  it('returns 409 when the payment becomes completed after it was read', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    // Simulates another request completing the payment between the read and
    // the conditional claim.
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 0 });

    const response = await patch({ action: 'reject' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/no longer rejectable/);
    expectNoSideEffectsAfterClaim();
  });

  it('returns 409 when the payment becomes refunded after it was read', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'processing' })
    );
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 0 });

    const response = await patch({ action: 'reject' });

    expect(response.status).toBe(409);
    expectNoSideEffectsAfterClaim();
  });
});

// ═══════════════════════════════════════════════════════════
// Generic transition matrix
// ═══════════════════════════════════════════════════════════
describe('PATCH /api/payment/[id] — generic status matrix', () => {
  it('rejects status=refunded without an action on a completed transaction', async () => {
    const response = await patch({ status: 'refunded', reason: 'bypass attempt' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/dedicated action/);
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('allows pending → processing with a conditional claim', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    mockTx.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'processing' })
    );

    const response = await patch({ status: 'processing' });

    expect(response.status).toBe(200);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'transaction-1', status: 'pending' },
      data: { status: 'processing' },
    });
    expect(mockTx.order.updateMany).not.toHaveBeenCalled();
    expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('allows pending → failed and marks the order failed', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    mockTx.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'failed' })
    );

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(200);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'transaction-1', status: 'pending' },
      data: { status: 'failed' },
    });
    expect(mockTx.order.updateMany).toHaveBeenCalledWith({
      where: { id: 'order-1', paymentStatus: { not: 'refunded' } },
      data: { paymentStatus: 'failed' },
    });
  });

  it('allows processing → failed', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'processing' })
    );
    mockTx.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'failed' })
    );

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(200);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'transaction-1', status: 'processing' },
      data: { status: 'failed' },
    });
  });

  it('rejects processing → pending', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'processing' })
    );

    const response = await patch({ status: 'pending' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/Cannot transition/);
    expectNoWrites();
  });

  it('rejects failed → pending', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'failed' })
    );

    const response = await patch({ status: 'pending' });

    expect(response.status).toBe(409);
    expectNoWrites();
  });

  it('rejects failed → processing', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'failed' })
    );

    const response = await patch({ status: 'processing' });

    expect(response.status).toBe(409);
    expectNoWrites();
  });

  it('treats pending → pending as a no-op without writing', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );

    const response = await patch({ status: 'pending' });

    expect(response.status).toBe(200);
    // The snapshot read plus the pre-response re-read.
    expect(mockDb.paymentTransaction.findUnique).toHaveBeenCalledTimes(2);
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('treats processing → processing as a no-op without writing', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'processing' })
    );

    const response = await patch({ status: 'processing' });

    expect(response.status).toBe(200);
    expect(mockDb.paymentTransaction.findUnique).toHaveBeenCalledTimes(2);
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('treats failed → failed as a no-op without rewriting the order', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'failed' })
    );

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(200);
    expect(mockDb.paymentTransaction.findUnique).toHaveBeenCalledTimes(2);
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it.each([
    ['pending', 'processing'],
    ['processing', 'failed'],
    ['failed', 'pending'],
  ])(
    'returns 409 when a %s → %s no-op re-read observes a changed state',
    async (snapshotStatus, currentStatus) => {
      mockDb.paymentTransaction.findUnique
        .mockResolvedValueOnce(transaction({ status: snapshotStatus }))
        .mockResolvedValueOnce(transaction({ status: currentStatus }));

      const response = await patch({ status: snapshotStatus });

      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/changed since it was read/);
      expect(mockDb.$transaction).not.toHaveBeenCalled();
      expectNoWrites();
    }
  );

  it('rejects completed → failed', async () => {
    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(409);
    expectNoWrites();
  });

  it('rejects cancelled → failed', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'cancelled' })
    );

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(409);
    expectNoWrites();
  });

  it('marks the order failed through a refunded-safe claim', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(200);
    expect(mockTx.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order-1', paymentStatus: { not: 'refunded' } },
      })
    );
  });

  it('returns 409 and rolls back when the linked order is already refunded', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    // The payment claim wins, but the refunded-safe order claim matches zero
    // rows and the in-transaction read reports a refunded order.
    mockTx.order.updateMany.mockResolvedValue({ count: 0 });
    mockTx.order.findUnique.mockResolvedValue({ paymentStatus: 'refunded' });

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/already refunded/);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
    expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('returns 500 and rolls back when the linked order is missing', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    mockTx.order.updateMany.mockResolvedValue({ count: 0 });
    mockTx.order.findUnique.mockResolvedValue(null);

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatch(/Order not found/);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
    expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('returns 409 when the state changes between the read and the claim', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    // Another request moved the transaction before this claim could run.
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 0 });

    const response = await patch({ status: 'processing' });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/changed since it was read/);
    expectNoSideEffectsAfterClaim();
  });

  it('rejects a stale failed → processing transition when the claim loses', async () => {
    // The snapshot says pending (so the matrix allows pending → processing),
    // but the row is now failed. The conditional claim must lose.
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 0 });

    const response = await patch({ status: 'processing' });

    expect(response.status).toBe(409);
    expectNoSideEffectsAfterClaim();
  });

  it('rejects a stale refunded → failed transition when the claim loses', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 0 });

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(409);
    expectNoSideEffectsAfterClaim();
  });

  it('never creates a wallet transaction on a successful generic update', async () => {
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );

    await patch({ status: 'processing' });

    expect(mockDb.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('returns 500 when the generic order update fails inside the transaction', async () => {
    // Mock-level evidence only: the payment claim and the order write share
    // one transaction client, so a thrown order error rolls both back.
    mockDb.paymentTransaction.findUnique.mockResolvedValue(
      transaction({ status: 'pending' })
    );
    mockTx.order.updateMany.mockRejectedValue(new Error('order update failed'));

    const response = await patch({ status: 'failed' });

    expect(response.status).toBe(500);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledTimes(1);
    expect(mockDb.order.updateMany).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════
// Authorization
// ═══════════════════════════════════════════════════════════
describe('PATCH /api/payment/[id] — authorization', () => {
  it('returns the admin guard response without touching the database', async () => {
    mockRequireAdmin.mockResolvedValue(
      NextResponse.json({ error: 'Forbidden – admin access required' }, { status: 403 })
    );

    const response = await patch({ action: 'refund', reason: 'unauthorized' });

    expect(response.status).toBe(403);
    expect(mockDb.paymentTransaction.findUnique).not.toHaveBeenCalled();
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });
});
