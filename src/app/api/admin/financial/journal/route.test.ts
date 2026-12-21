import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  getAdminActorId: vi.fn(),
  findManyAccounts: vi.fn(),
  findJournalEntry: vi.fn(),
  transaction: vi.fn(),
  tx: {
    journalEntry: { updateMany: vi.fn(), findUnique: vi.fn() },
    ledgerAccount: { updateMany: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

vi.mock('@/lib/auth-utils', () => ({
  requireAdmin: mocks.requireAdmin,
  getAdminActorId: mocks.getAdminActorId,
}));
vi.mock('@/lib/db', () => ({
  db: {
    ledgerAccount: { findMany: mocks.findManyAccounts },
    journalEntry: { findFirst: vi.fn(), findUnique: mocks.findJournalEntry },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@/lib/serialize', () => ({
  serializeDecimal: (value: unknown) => value,
}));

import { PATCH, POST } from './route';

function post(lines: unknown[]) {
  return POST(new NextRequest('http://localhost/api/admin/financial/journal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      descriptionEn: 'Validation test',
      entryDate: '2026-12-21T00:00:00.000Z',
      lines,
    }),
  }));
}

describe('admin journal amount validation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireAdmin.mockResolvedValue(null);
    mocks.getAdminActorId.mockResolvedValue('admin-1');
    mocks.transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => Promise<unknown>) => callback(mocks.tx));
    mocks.tx.journalEntry.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.auditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  it('rejects non-finite numeric strings before database access', async () => {
    const response = await post([
      { accountId: 'account-1', debit: 'Infinity', credit: 0 },
      { accountId: 'account-2', debit: 0, credit: 'Infinity' },
    ]);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('finite numeric amounts'),
    });
    expect(mocks.findManyAccounts).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rolls back posting when an account was deactivated after draft creation', async () => {
    mocks.findJournalEntry.mockResolvedValue({
      id: 'entry-1',
      entryNumber: 'JE-20261221-0001',
      status: 'draft',
      lines: [{ accountId: 'account-1', debit: 10, credit: 0 }],
    });
    mocks.tx.journalEntry.findUnique.mockResolvedValue({
      id: 'entry-1',
      entryNumber: 'JE-20261221-0001',
      status: 'posted',
      lines: [{
        accountId: 'account-1',
        debit: 10,
        credit: 0,
        account: { id: 'account-1', type: 'asset', isActive: false },
      }],
    });

    const response = await PATCH(new NextRequest('http://localhost/api/admin/financial/journal', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'entry-1', status: 'posted' }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'JOURNAL_ACCOUNT_INACTIVE' });
    expect(mocks.tx.ledgerAccount.updateMany).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it('rejects journal lines that reference inactive ledger accounts', async () => {
    mocks.findManyAccounts.mockResolvedValue([
      { id: 'account-1', isActive: false },
      { id: 'account-2', isActive: true },
    ]);

    const response = await post([
      { accountId: 'account-1', debit: 10, credit: 0 },
      { accountId: 'account-2', debit: 0, credit: 10 },
    ]);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'JOURNAL_ACCOUNT_INACTIVE' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects null or non-object journal lines with a client error', async () => {
    const response = await post([null]);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('line must be an object'),
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
